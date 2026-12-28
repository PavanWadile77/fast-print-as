-- FastPrint private Storage bucket for customer print documents
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'print-files',
  'print-files',
  false,
  20971520, -- 20 MB maximum per file
  ARRAY[
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/jpeg',
    'image/png'
  ]
)
ON CONFLICT (id) DO UPDATE SET
  public = false,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Ensure no permissive anonymous or direct authenticated client policies expose print-files.
-- All uploads, downloads, and deletions go through short-lived signed URLs issued after
-- Firebase Firestore / Firebase Auth ID token verification, or trusted server-side Print Agent.
DROP POLICY IF EXISTS "Public read print-files" ON storage.objects;
DROP POLICY IF EXISTS "Anon upload print-files" ON storage.objects;
DROP POLICY IF EXISTS "Authenticated access print-files" ON storage.objects;
