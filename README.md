# Fieldnotes

A mobile-first, local-first job ticket organizer. The app runs as a static PWA with no server account or third-party ticket upload. Job records are stored in browser local storage and original photos in IndexedDB.

## Run locally

Serve this directory over HTTPS (or `localhost`) so the browser can grant camera access. For example, with Python installed:

```sh
python3 -m http.server 8080
```

Open `http://localhost:8080`.

## Ticket scanning and review

Use **Scan a ticket** to capture an image in the app, or select an existing photo. If live camera access is unavailable in the browser, the app opens the device's native camera/photo picker instead. On iPhone, allow camera access for Chrome in iOS Settings if prompted. A scan is saved as a reviewable job immediately so closing the editor does not lose it. Photos are kept in app-managed IndexedDB storage and are not intentionally saved to the device camera roll. Tesseract.js reads the ticket on-device and crops/normalizes the page before OCR. Customer/contact, street address, and labeled pre-tax subtotal fields are extracted where recognized; the original OCR text is available in the review form. If the subtotal is unclear, the scanner rereads the located row, tries high-contrast and alternate-layout scans, and separately scans the aligned amount column when it can confirm the Subtotal, Tax, and Total labels. An unlabeled amount or after-tax total is not used as the pre-tax price; enter the subtotal manually if it is unclear. On the first scan, the app downloads the OCR engine and English model; the ticket photo itself stays on-device and is not uploaded. Customer names drop a trailing city that matches the address, and amounts that add up (subtotal + tax = total) cross-check the subtotal. The user must confirm the actual completion date and approve each result.

**Photo gallery:** Settings → *Open photo gallery* (or **Photos** inside a job) lists every photo saved for each job with an on-device clarity estimate (sharpness, lighting, contrast, glare, resolution). The photo marked *Used for scanning* is the one re-read; a *Recommended* badge suggests a clearer one. Retaking a photo keeps the earlier one in the gallery, where you can switch the scanner photo, re-read from it, or delete extras. New scans are also compared with saved photos so likely duplicate tickets are flagged.

Potential duplicates are flagged for review by matching customer/date or date/price; the user decides whether the ticket is a separate job. Reports include verified jobs only and can be printed/saved as PDF or exported as CSV. The earnings summary distinguishes confirmed commission from projected commission, which includes jobs still awaiting review.

Use **Mark Full Set complete** after reviewing all tickets in that set. The report then shows the earliest and latest verified completion dates, rather than the pay-period boundaries. Reopen the set to hide that range; adding, deleting, or changing a job also reopens affected sets so they can be reviewed again. Completion status is included in backups.

Use the arrows beside **Full Set** to browse saved sets. At the newest set, the right arrow offers to create another blank set. Jobs stay in the set being viewed, regardless of completion date; select Week 1 or Week 2 during review, and the day is determined from the date. Existing jobs and older backups are grouped into sets using their former pay-period dates during migration.

## Data and privacy

Records and photos remain in the browser's local storage for this origin. In Settings, **Export backup** downloads a JSON file containing all job records and ticket photos; **Import backup** validates and replaces the current app data with a backup. Keep the backup somewhere safe, since it contains private customer information and original ticket images. **Reset all app data** permanently removes all saved jobs and ticket photos from this device after confirmation. Clearing browser site data, uninstalling a browser, or switching devices can also remove access to local data. The app does not sync or upload backups to a server.
