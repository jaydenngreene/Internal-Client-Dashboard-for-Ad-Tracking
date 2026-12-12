# Archive creatives (archive-creatives)

Saves every creative a client ran on Meta, plus the Kado creative-testing images that never went to Meta, to Jayden's SSD at `E:\Clients\<client>\creatives\`. That way GCG keeps a full record, and at offboarding we can hand everything over.

The script runs on Jayden's machine. Kado's server doesn't run it. It reads the client's Meta connection (the `facebook_ads` token and ad account, the same one creative testing and video ads use) from Kado's database, and only reads from Meta. It never prints tokens.

## Run it

From the repo root:

```
npm run archive-creatives --workspace api -- "Nothing But Buckets"
npm run archive-creatives --workspace api -- oko --since 2026-11-01
npm run archive-creatives --workspace api -- --all
npm run archive-creatives --workspace api -- oko --out D:\Backup\Clients
```

You can also run it with the pooler env file, the same way as the other DB scripts:

```
node -r <pooler env file> -r tsx/cjs api/scripts/archiveCreatives.ts oko
```

| Option | Meaning |
|---|---|
| `<client>` | Kado client name (any case, or the folder name, e.g. `nothing-but-buckets`) or client id |
| `--all` | Every client with a Meta connection or Kado test images. **It skips any client that has no folder in `--out` yet**, so it never creates folders for old or test clients. To archive one of those, run it with the client's name. |
| `--since YYYY-MM-DD` | Only ads created on or after this date (ET). Rows already in the index for older ads are kept. |
| `--out <folder>` | Root folder. Default `E:\Clients`. |

`DATABASE_URL` comes from the preloaded env file or the repo's `.env`.

## Where files go

```
E:\Clients\<client>\creatives\ads\        (the same folders ads are filed in by hand)
  _meta_ads_index.csv
  static\
    <ad name>__<ad id>.jpg                 single image
    <ad name>__<ad id>__1.jpg, __2.png     carousel cards / several assets
    KadoTest_<concept id>__4x5.png         Kado test images that never ran on Meta
  video\
    <ad name>__<ad id>.mp4
    <ad name>__<ad id>__video-thumb.jpg    thumbnail, when Meta won't give the video file
```

- **Which ads: only ours, going forward.** Ads created on or after 2026-12-11 (`ARCHIVE_FROM`) and on or after the client's GCG start date in Kado (Settings > General > Client profile), whichever is later; with `--since`, the latest of the three. Older ads of current clients are never archived. A client with no start date is skipped until one is set (or `--since` is given). Deleted ads can't be listed by Meta.
- **No duplicates.** A file whose content is already in the folder (saved by hand under another name) isn't saved again; its row says "already saved under another name".
- **Client folders** follow a fixed map: OKO → `oko`, BlackB4U → `blackb4u`, Nothing But Buckets → `nothing-but-buckets`, DW Appeal → `dw-appeal`, IKO Sportswear → `iko-sportswear`. Any other name becomes a slug (`api/scripts/archiveCreatives/core.ts`, `CLIENT_FOLDER_MAP`).
- **Images** come from the original upload (adimages) when Meta has one. Otherwise the script saves the creative's image URL.
- **Videos** come from `/{video_id}?fields=source`. Videos posted from the client's Facebook Page belong to the Page, so the script asks for a Page token and tries again. If Meta still won't give a file, it saves the thumbnail and notes it in the ad's `notes` column; download those from Ads Manager by hand.

### _meta_ads_index.csv

The file has one row per ad: `ad_id, ad_name, campaign, ad_set, status, created_date, primary_text, headline, description, cta, link, files, spend_to_date, notes`.

`spend_to_date` is the ad's total spend in Kado's `ad_costs`. It is blank when Kado has no spend for that ad. `files` lists the saved file paths, relative to `ads\`.

The CSV is rewritten on every run, so spend and status stay current. Rows for ads that are no longer returned (because of `--since`, or because they were deleted on Meta) are kept. The file is UTF-8 with a BOM so Excel shows emoji correctly.

## Reruns

You can safely run it again. Files that are already on disk are skipped without being downloaded. Downloads are written to a `.part` file first, so an interrupted run never leaves a half file that looks finished.

At the end, the script prints a summary for each client: ads found, new files, files already saved, failures, and videos to grab by hand. If anything failed, it exits with code 1.

## When to run it

- **Monthly**, for example the first week of each month: `--all`, or each client with `--since` set to the start of last month.
- **At offboarding:** run it once for the client without `--since`, so you have everything since they started with us. Check the `notes` column for videos you still need to download from Ads Manager. Do this before the Meta access is removed.
