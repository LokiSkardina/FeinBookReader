# FeinBookReader

FeinBookReader is a minimalist ebook reader for Windows. Organize your books, open one, and pick up where you left off. The reader saves your place automatically. There are no manual bookmarks, slideshows, or text-to-speech features.

It supports **DRM-free EPUB, FB2, and TXT** books, including books inside ZIP archives. The interface is in English. You can read books in other languages using a font that supports their characters.

## Get started

1. Extract the entire portable ZIP to a folder where you can save files.
2. Double-click **Fein Book Reader.exe**. The reader opens in its own window without a command prompt or browser tabs.
3. Click **Add book** to copy a book into your library. To add several books at once, place the files or ZIP archives in the `books` folder next to the executable. The library updates automatically.

The portable build runs on **Windows 10 or 11 (x64)** with .NET Framework 4.8 and Microsoft Edge WebView2 Runtime. WebView2 displays the interface inside the app. Node.js is bundled, and you can read offline.

## Library

Use the sidebar to search by title or author and switch between **All Books**, **Reading**, **To Read**, **Finished**, and **Favorites**. The **Sort by** menu in the upper right lets you sort by title, author, date added, or last opened. You can also sort by genre when that information is available.

![Library with a sidebar, search, book covers, and sorting controls](screenshots/1.jpg)

Click a cover to start or resume reading. Right-click it to change the reading status, add the book to **Favorites**, or move it to **Trash**.

Moving a book to **Trash** leaves the file in place. You can restore it or choose **Delete permanently**. After you confirm, the reader deletes the file shown in the dialog or removes just the selected book from a shared ZIP archive.

## Reading

Click the book title at the top to open the table of contents when available. Use **Previous** and **Next** at the bottom to turn pages. To jump to a page, enter its number in the **Page** field and press **Enter**.

![Reading view with the book title at the top and page controls at the bottom](screenshots/2.png)

| Action | Keyboard shortcut |
| --- | --- |
| Previous page | ← or Page Up |
| Next page | → or Page Down |
| Toggle full screen | F11 |

Click **Library** to return to your books. The reader remembers your position in the text, so the page number may change if you resize the window or adjust the font.

## Reading settings

Click the sun or moon in the upper right to switch between light and dark themes. Click the gear to choose a font, adjust the text size, or switch between **Portrait** and **Landscape** layouts.

![Reading settings for font, text size, and page layout](screenshots/3.png)

## Move or back up your library

Close the reader before copying its folder to another drive or computer. To back up just your library and preferences, keep these two folders together.

- **`books`** contains your book files and archives. Finishing a book leaves its file here.
- **`data`** contains the catalog, favorites, reading positions, settings, cover images, text cache, and a dedicated WebView2 profile. If you clear only `data/books`, the reader rebuilds the cached text from the original files as you open them.

The reader keeps its data alongside the executable. Windows and system components may keep their own logs elsewhere.
