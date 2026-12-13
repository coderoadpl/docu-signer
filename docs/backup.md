# Nightly backup runbook

The nightly backup cron runs from the private `docu-signer--backup` repository,
whose workflow checks out this repo and runs `scripts/backup.ts` at `01:17 UTC`
every day and can also be dispatched manually. That is 03:17 in Warsaw during
summer time and 02:17 during winter time. An unconfigured repository skips the
job cleanly. Configured failures remain red so GitHub notifications can alert
the owner.

The job writes a full, self-contained ZIP to the dedicated CodeRoad Shared
Drive folder. It downloads the newest valid prior ZIP from Drive as a local
mirror, then downloads only new or changed private objects from Vercel Blob
or S3. If no prior ZIP is valid, the log explicitly announces a full download.
A new archive is verified in Drive before retention moves older copies to Trash.
Retention keeps seven distinct daily copies and one representative from each of
the four most recent UTC weeks, preferring Sunday.

The same folder contains `docu-signer-backup-transfer-ledger.json`. Before any
Blob body is downloaded, the job reserves that run's planned bytes in this
small ledger and reads the reservation back. A failed run therefore consumes
its reservation instead of silently losing transfer accounting; successful
month-to-date usage is also recorded inside `backup.json` and the ZIP's Drive
metadata. Do not edit or delete the ledger during a month.

## Archive contents

- `database.sql`: plain
  `pg_dump --format=plain --no-owner --no-acl --exclude-schema=neon_auth`
  output from a direct, unpooled PostgreSQL connection. The platform-provisioned
  `neon_auth` schema is deliberately absent from every dump: the application
  never writes it, and the read-only backup role cannot lock its tables.
- `blobs/<pathname>`: every private object at its exact logical pathname.
- `blobs-manifest.json`: pathname, ETag, size, content type, and SHA-256 for each
  Blob.
- `INDEX.txt`: human-readable document-to-file-to-`blobs/<pathname>` listing,
  with Blob objects missing from `document_files.storage_key` under `ORPHANS`.
- `backup.json`: format and source metadata plus per-run and month-to-date Blob
  download bytes.
- `SHA256SUMS`: SHA-256 for every other file in the archive.
- `RESTORE.txt`: the concise restore checklist bundled with the data.

## Owner setup checklist

1. In Google Cloud Console, select or create a small CodeRoad project. Open
   **APIs & Services → Library**, find **Google Drive API**, and click
   **Enable**.
2. Open **IAM & Admin → Service Accounts → Create service account**. Create a
   dedicated backup identity, open it, choose **Keys → Add key → Create new
   key → JSON**, and save the one downloaded JSON key securely.
3. In Google Drive while signed in to CodeRoad, open **Shared drives → New** and
   create `Docu Signer Backups`. In **Manage members**, add the service account
   email from the JSON as **Content manager**. The Workspace administrator must
   allow Shared Drives and, when Google classifies the service account as
   external, external members. Use **Manager** only if permanent deletion rather
   than normal Trash retention is deliberately required.
4. Inside that Shared Drive, create the folder `docu-signer`. Open it and copy
   the folder ID from the URL segment after `/folders/`.
5. In Neon Console, open the production project and click **Connect**. Turn
   **Connection pooling** off and copy the direct connection string. Confirm its
   hostname does not contain `-pooler`.
6. In GitHub open the private `docu-signer--backup` repository's
   **Settings → Secrets and variables → Actions**. Create these
   repository secrets:
   - `NEON_DATABASE_URL_UNPOOLED`: the direct Neon production URL.
   - `BLOB_READ_WRITE_TOKEN`: the credential for the private production Blob
     store.
   - `GOOGLE_SERVICE_ACCOUNT_JSON`: the complete downloaded JSON key, including
     its private-key line breaks.
7. On the **Variables** tab create `GOOGLE_DRIVE_FOLDER_ID` with the folder ID
   from step 4. The workflow also accepts a repository secret with that name,
   but a variable is preferred because the ID is not a credential.
8. In that repository's **Actions → backup → Run workflow**, dispatch the first
   run. Confirm the
   log says the upload was verified, then inspect the ZIP in the Shared Drive.
   Enable GitHub Actions failure notifications for the repository owner. Once a
   month, confirm the newest timestamp and test the ZIP checksum listing.

### Backup from self-hosted PostgreSQL and S3

The existing cron configuration continues to work unchanged. The script prefers
`BACKUP_DATABASE_URL` and falls back to `NEON_DATABASE_URL_UNPOOLED`; the selected
URL must be direct and use `postgres://` or `postgresql://`. `BACKUP_STORAGE_DRIVER` defaults to `vercel-blob`, which requires `BLOB_READ_WRITE_TOKEN`. For `s3`, set
`S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY` (with optional `S3_ENDPOINT`
and `S3_FORCE_PATH_STYLE` for S3-compatible stores outside AWS), without a Blob token. The backup
identity needs `s3:ListBucket` on the bucket and `s3:GetObject` on its objects; the runtime and
migration identities need `s3:ListBucket` on the bucket (so missing keys return 404 rather than 403)
plus `s3:GetObject`, `s3:PutObject`, and `s3:DeleteObject` on the bucket objects. Supply
the new settings to the backup process when switching drivers; the existing
cron workflow is not migrated by this change. The ZIP format, checksum and
index files, retention, and transfer ledger work the same way for both stores.

Optional repository variables change the guards:
`BACKUP_BLOB_MONTHLY_DOWNLOAD_LIMIT_BYTES` defaults to 5 GB and
`BACKUP_DATABASE_DAILY_MAX_BYTES` defaults to 100 MB.

## Restore one ZIP

1. Disable application writes. Download one ZIP, unpack it, and from its root
   run `sha256sum --check SHA256SUMS`. Confirm every manifest entry has a matching
   `blobs/<pathname>` file and that the manifest count, byte totals, individual
   sizes, and SHA-256 values match. Stop on any mismatch.
2. Create an empty target PostgreSQL database, preferably on the same or a newer
   PostgreSQL major version, and copy its direct/unpooled URL. Restore with:

   ```bash
   psql "$TARGET_DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f database.sql
   ```

3. Create an empty **private** object store. For S3, use the backup-directory
   migration command in the next section. For Vercel Blob, for every entry in
   `blobs-manifest.json`, upload `blobs/<pathname>` with the existing Vercel Blob
   SDK using exactly:
   `put(pathname, stream, { access: 'private', addRandomSuffix: false, contentType, token })`.
   Restoring to an empty store avoids mixing versions; do not overwrite or prune
   a nonempty store without a separately reviewed migration plan.
4. Use `INDEX.txt` to map pathnames back to human documents during triage. Query
   every restored `document_files.storage_key` and confirm that pathname exists
   in the new store with the manifest size and content type. Download and compare
   SHA-256 for every object. Investigate every `ORPHANS` entry before deciding
   whether to re-upload or discard it.
5. Set the deployment's new `DATABASE_URL`, direct database URL, and storage
   credentials. Deploy, then smoke-test sign-in, document listing, preview, and
   download. Re-enable user access and writes only after all checks pass.

No database rewrite is needed when changing the storage provider or hostname:
`document_files.storage_key` stores the logical pathname.

## Copy between Blob and S3

Run the migration from this repository with `pnpm exec tsx`. Supply the S3
bucket, region and credentials through the environment; omit `S3_ENDPOINT`
and `S3_FORCE_PATH_STYLE` to use the SDK defaults. Supply
`BLOB_READ_WRITE_TOKEN` only for live Blob reads or writes.

```bash
pnpm exec tsx scripts/migrate-blobs-to-s3.ts --dry-run
```

Remove `--dry-run` to copy live Blob objects into S3. To restore an unpacked
backup directory directly into S3 (without accessing Vercel Blob), run:

```bash
pnpm exec tsx scripts/migrate-blobs-to-s3.ts --from-backup-dir /path/to/unpacked-backup --verify-existing
```

To copy the S3 delta back to Blob during rollback:

```bash
pnpm exec tsx scripts/migrate-blobs-to-s3.ts --direction s3-to-blob --verify-existing
```

Run against a stable source and stop application writes for the final cutover
or rollback pass. The script does not delete destination-only objects. A
missing or differently sized destination object is copied; by default an
existing object of the same size is skipped. Use `--verify-existing` on the
final pass and when resuming an interrupted copy: it checks SHA-256 and content
type on same-size objects and stops on a conflict rather than overwriting them.
Every upload preserves the source key and content type and counts as copied
only after a byte-length and SHA-256 readback. For backup directories, the
script validates the manifest and checks each body it reads against the
archived checksum before copying it. `--dry-run` prints object counts and
planned bytes without writing; with `--verify-existing` it still downloads
bodies for the requested comparisons.

## Free-plan guards and paid-tier triggers

- Vercel Hobby includes 1 GB Blob storage, 10 GB monthly Blob transfer, 10,000
  Simple Operations, and 2,000 Advanced Operations. It blocks access instead of
  billing overage. The backup ceiling reserves half of the transfer allowance
  for the application; raise it only after moving to Vercel Pro or reviewing
  actual usage.
- Neon Free includes 0.5 GB database storage and 5 GB monthly public network
  transfer. Daily `pg_dump` is skipped above 100 MiB by default because a full
  dump every day would endanger that allowance. At the warning, change the cron
  to weekly or upgrade to Neon Launch before resuming.
- Upgrade Workspace storage or shorten retention before the Shared Drive's
  pooled storage fills.
- GitHub Free includes 2,000 private-repository Actions minutes per month. This
  job should remain well below that, but sustained growth or a larger runner can
  require paid Actions usage.
