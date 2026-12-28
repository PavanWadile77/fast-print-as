package com.company.FastPrint;

import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.text.TextUtils;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.widget.Toast;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.google.firebase.FirebaseApp;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

public class MainActivity extends BridgeActivity {

    private static final String APP_ORIGIN = "https://fast-print-shop.web.app/";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (FirebaseApp.getApps(this).isEmpty()) {
            FirebaseApp.initializeApp(this);
        }
        if (this.bridge != null && this.bridge.getWebView() != null) {
            WebView wv = this.bridge.getWebView();
            wv.addJavascriptInterface(new FastPrintJsBridge(), "FastPrintNative");
            this.bridge.setWebViewClient(new BridgeWebViewClient(this.bridge) {
                @Override
                public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                    super.onReceivedError(view, request, error);
                    if (request != null && request.isForMainFrame()) {
                        String detail = error != null && error.getDescription() != null
                            ? error.getDescription().toString()
                            : "Unable to connect to FastPrint servers.";
                        view.post(() -> view.loadDataWithBaseURL(
                            APP_ORIGIN,
                            buildOfflineFallbackHtml(detail),
                            "text/html",
                            "UTF-8",
                            APP_ORIGIN
                        ));
                    }
                }
            });
            wv.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
                if (url != null && (url.startsWith("https://") || url.startsWith("upi://"))) {
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                        startActivity(intent);
                    } catch (ActivityNotFoundException ignored) {
                        runOnUiThread(() -> Toast.makeText(
                            MainActivity.this,
                            "No app found on device to open link or download.",
                            Toast.LENGTH_SHORT
                        ).show());
                    } catch (Exception ignored) {
                    }
                }
            });
        }
    }

    private String buildOfflineFallbackHtml(String rawDetail) {
        String safeDetail = TextUtils.htmlEncode(rawDetail == null ? "" : rawDetail);
        return "<!DOCTYPE html><html lang='en'><head><meta charset='UTF-8'>"
            + "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            + "<title>FastPrint - Connection Required</title>"
            + "<style>"
            + "body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#F8FAFC;color:#0F172A;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;box-sizing:border-box}"
            + ".card{background:#fff;border:1px solid #E2E8F0;border-radius:14px;padding:26px;max-width:420px;width:100%;text-align:center;box-shadow:0 4px 18px rgba(15,23,42,.06)}"
            + ".badge{width:46px;height:46px;border-radius:12px;background:#2563EB;color:#fff;font-weight:800;font-size:18px;display:inline-flex;align-items:center;justify-content:center;margin-bottom:12px}"
            + "h1{margin:0 0 8px;font-size:20px}p{margin:0 0 14px;color:#475569;font-size:14px;line-height:1.5}"
            + ".detail{background:#F1F5F9;border-radius:8px;padding:8px 10px;font-size:12px;color:#64748B;margin-bottom:18px;word-break:break-word}"
            + "button{background:#2563EB;color:#fff;border:0;border-radius:10px;padding:12px 20px;font-weight:700;font-size:15px;width:100%;cursor:pointer}"
            + "</style></head><body><div class='card'>"
            + "<div class='badge'>FP</div>"
            + "<h1>Cannot Reach FastPrint</h1>"
            + "<p>Please check your mobile data or Wi-Fi connection and tap Retry.</p>"
            + "<div class='detail'>" + safeDetail + "</div>"
            + "<button type='button' onclick=\"window.location.replace('" + APP_ORIGIN + "')\">Retry Connection</button>"
            + "</div></body></html>";
    }

    private class FastPrintJsBridge {
        @JavascriptInterface
        public void saveBase64File(final String fileName, final String mimeType, final String base64Data) {
            try {
                byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                String safeName = (fileName == null || fileName.trim().isEmpty())
                    ? "fastprint-file"
                    : fileName.replaceAll("[^A-Za-z0-9._-]", "_");
                String safeMime = (mimeType == null || mimeType.trim().isEmpty())
                    ? "application/octet-stream"
                    : mimeType;

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/FastPrint");
                    ContentResolver resolver = getContentResolver();
                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri != null) {
                        try (OutputStream out = resolver.openOutputStream(uri)) {
                            if (out != null) out.write(bytes);
                        }
                    }
                } else {
                    File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "FastPrint");
                    if (!dir.exists()) dir.mkdirs();
                    File target = new File(dir, safeName);
                    try (FileOutputStream fos = new FileOutputStream(target)) {
                        fos.write(bytes);
                    }
                }

                runOnUiThread(() -> Toast.makeText(
                    MainActivity.this,
                    "Saved to Downloads/FastPrint: " + safeName,
                    Toast.LENGTH_LONG
                ).show());
            } catch (Exception ex) {
                runOnUiThread(() -> Toast.makeText(
                    MainActivity.this,
                    "Could not save file: " + ex.getMessage(),
                    Toast.LENGTH_SHORT
                ).show());
            }
        }
    }
}
