-- FastPrint public Storage bucket for Android Release APK distribution
-- Preserves the private print-files bucket and all existing objects/policies unchanged.
-- Public buckets serve GET /storage/v1/object/public/app-downloads/<file> directly;
-- writes, updates, deletes, and bucket listings require service_role credentials.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'app-downloads',
  'app-downloads',
  true,
  52428800, -- 50 MB maximum per file
  ARRAY[
    'application/vnd.android.package-archive',
    'application/octet-stream'
  ]
)
ON CONFLICT (id) DO UPDATE SET
  public = true,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;
