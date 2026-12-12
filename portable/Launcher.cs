using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Fein Book Reader")]
[assembly: AssemblyProduct("Fein Book Reader")]

internal static class Launcher
{
    internal const string Title = "FeinBookReader";
    internal static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    internal static readonly string App = Path.Combine(Root, "app");
    internal static readonly string Data = Path.Combine(Root, "data");
    internal static readonly string Profile = Path.Combine(Data, "webview");

    [STAThread]
    static void Main()
    {
        try
        {
            Directory.SetCurrentDirectory(Root);
            var temp = Directory.CreateDirectory(Path.Combine(Data, "temp")).FullName;
            foreach (var key in new[] { "TEMP", "TMP", "TMPDIR" })
                Environment.SetEnvironmentVariable(key, temp);
            Environment.SetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER", Profile);

            // A second instance must never overwrite the first one's catalog.
            using (var guard = new FileStream(Path.Combine(Data, "reader.lock"), FileMode.OpenOrCreate,
                       FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose))
            {
                AppDomain.CurrentDomain.AssemblyResolve += ResolveWebView;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Run();
            }
        }
        catch (IOException)
        {
            Error("The reader may already be open. Check that its folder is writable and try again.");
        }
        catch (UnauthorizedAccessException)
        {
            Error("Extract the entire archive to a folder where you can save books and settings.");
        }
        catch (Exception ex)
        {
            Error("Could not start the reader. Extract all files from the archive and try again.\n\n" + ex.Message);
        }
    }

    private static Assembly ResolveWebView(object sender, ResolveEventArgs args)
    {
        var name = new AssemblyName(args.Name).Name;
        if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
        return Assembly.LoadFrom(Path.Combine(App, name + ".dll"));
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static void Run()
    {
        CoreWebView2Environment.SetLoaderDllFolderPath(App);
        using (var window = new ReaderWindow()) Application.Run(window);
    }

    internal static void Error(string message)
    {
        MessageBox.Show(message, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}

internal sealed class ReaderWindow : Form
{
    private readonly WebView2 view = new WebView2();
    private Process server;
    private readonly TaskCompletionSource<bool> saved = new TaskCompletionSource<bool>();
    private bool ready;
    private bool closing;
    private bool fullscreen;
    private Rectangle previousBounds;
    private FormWindowState previousState;

    public ReaderWindow()
    {
        Text = Launcher.Title;
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(720, 500);
        Size = new Size(1200, 800);
        WindowState = FormWindowState.Maximized;
        view.Dock = DockStyle.Fill;
        view.AllowExternalDrop = false;
        view.DefaultBackgroundColor = Color.FromArgb(248, 246, 237);
        Controls.Add(view);
    }

    private async Task<string> StartServer()
    {
        var info = new ProcessStartInfo(Path.Combine(Launcher.App, "node.exe"), "server.mjs --portable");
        info.WorkingDirectory = Launcher.App;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.RedirectStandardInput = true;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        foreach (var name in new[] { "NODE_OPTIONS", "NODE_PATH", "NODE_COMPILE_CACHE", "NODE_V8_COVERAGE", "NODE_REDIRECT_WARNINGS" })
            info.EnvironmentVariables.Remove(name);
        server = Process.Start(info);
        var errors = server.StandardError.ReadToEndAsync();
        var output = server.StandardOutput.ReadLineAsync();
        if (await Task.WhenAny(output, Task.Delay(20000)) != output)
            throw new TimeoutException("The local reader did not start in time.");
        var address = await output;
        Uri uri;
        if (!Uri.TryCreate(address, UriKind.Absolute, out uri) || uri.Scheme != "http" || uri.Host != "127.0.0.1")
        {
            var detail = address == null ? (await errors).Trim() : "";
            throw new IOException(detail.Length > 0 ? detail :
                "Check that the app, data and books folders are available and writable.");
        }
        return address;
    }

    protected override async void OnShown(EventArgs args)
    {
        base.OnShown(args);
        try
        {
            var address = await StartServer();
            if (closing) return;
            var options = new CoreWebView2EnvironmentOptions();
            options.AdditionalBrowserArguments = "--disable-background-networking --disable-component-update --disable-sync";
            var environment = await CoreWebView2Environment.CreateAsync(null, Launcher.Profile, options);
            if (closing) return;
            await view.EnsureCoreWebView2Async(environment);
            if (closing) return;
            var core = view.CoreWebView2;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.NewWindowRequested += (s, e) => e.Handled = true;
            core.DownloadStarting += (s, e) => e.Cancel = true;
            core.NavigationStarting += (s, e) => e.Cancel = e.Uri != address;
            core.DocumentTitleChanged += (s, e) => Text = core.DocumentTitle;
            core.ContainsFullScreenElementChanged += (s, e) => SetFullscreen(core.ContainsFullScreenElement);
            core.WebMessageReceived += (s, e) => {
                if (e.Source == address && e.WebMessageAsJson == "\"saved\"") saved.TrySetResult(true);
            };
            core.NavigationCompleted += (s, e) => {
                if (closing) return;
                if (!e.IsSuccess)
                {
                    Launcher.Error("Could not load the local library. Close the reader and try again.");
                    Close();
                    return;
                }
                ready = true;
                view.Focus();
            };
            core.Navigate(address);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            if (closing) return;
            Launcher.Error("Microsoft Edge WebView2 Runtime is required to display the reader.");
            Close();
        }
        catch (Exception ex)
        {
            if (closing) return;
            Launcher.Error("Could not open the reader.\n\n" + ex.Message);
            Close();
        }
    }

    private void SetFullscreen(bool value)
    {
        if (fullscreen == value) return;
        fullscreen = value;
        if (value)
        {
            var screen = Screen.FromControl(this);
            previousState = WindowState;
            previousBounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.None;
            Bounds = screen.Bounds;
        }
        else
        {
            FormBorderStyle = FormBorderStyle.Sizable;
            Bounds = previousBounds;
            WindowState = previousState;
        }
    }

    protected override async void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        if (!ready || e.CloseReason != CloseReason.UserClosing)
        {
            closing = true;
            return;
        }
        e.Cancel = true;
        if (closing) return;
        closing = true;
        try
        {
            view.CoreWebView2.PostWebMessageAsString("closing");
            await Task.WhenAny(saved.Task, Task.Delay(2500));
        }
        catch (InvalidOperationException) { }
        catch (COMException) { }
        ready = false;
        // Leave the WebView callback before disposing its window.
        if (!IsDisposed) BeginInvoke(new Action(Close));
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        view.Dispose();
        if (server != null)
        {
            try
            {
                server.StandardInput.Close();
                server.WaitForExit(5000);
            }
            catch (IOException) { }
            finally { server.Dispose(); }
        }
        base.OnFormClosed(e);
    }
}
