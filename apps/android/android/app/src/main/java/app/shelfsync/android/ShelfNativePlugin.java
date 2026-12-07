package app.shelfsync.android;

import android.content.Intent;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Native pieces the web UI can't do itself:
 *  - pick a folder and hand the embedded Node a real filesystem path,
 *  - "All files access" so Node can read books where they are,
 *  - a multicast lock so mDNS discovery works on Wi-Fi,
 *  - a foreground service so the phone keeps sharing books in the background.
 */
@CapacitorPlugin(name = "ShelfNative")
public class ShelfNativePlugin extends Plugin {
    private WifiManager.MulticastLock multicastLock;

    /**
     * Node can be started once per process, and a second start crashes it (SIGTRAP in node::Start).
     * capacitor-nodejs only remembers "started" per plugin instance, and the plugin is recreated
     * with the activity: whenever Android recreates the screen (returning from the file picker or
     * the permission screen on phones that reclaim background activities, or reopening the app
     * while its sharing service keeps the process alive), the web view would start Node again.
     * This flag lives as long as the process does, exactly like Node.
     */
    private static final AtomicBoolean nodeClaimed = new AtomicBoolean(false);

    /** True for exactly one caller per process: that caller starts Node. */
    @PluginMethod
    public void claimNodeStart(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("first", nodeClaimed.compareAndSet(false, true));
        call.resolve(ret);
    }

    @Override
    public void load() {
        WifiManager wifi = getContext().getApplicationContext().getSystemService(WifiManager.class);
        if (wifi != null) {
            multicastLock = wifi.createMulticastLock("shelfsync-mdns");
            multicastLock.setReferenceCounted(false);
            multicastLock.acquire();
        }
        ShelfService.start(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        if (multicastLock != null && multicastLock.isHeld()) multicastLock.release();
    }

    private boolean hasAllFilesAccess() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.R || Environment.isExternalStorageManager();
    }

    @PluginMethod
    public void pickFolder(PluginCall call) {
        if (!hasAllFilesAccess()) {
            Intent intent = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:" + getContext().getPackageName()));
            startActivityForResult(call, intent, "afterAllFilesAccess");
            return;
        }
        openTreePicker(call);
    }

    @ActivityCallback
    private void afterAllFilesAccess(PluginCall call, ActivityResult result) {
        if (!hasAllFilesAccess()) {
            call.reject("ShelfSync needs \"All files access\" to read books where they are stored.");
            return;
        }
        openTreePicker(call);
    }

    private void openTreePicker(PluginCall call) {
        startActivityForResult(call, new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), "afterTreePicked");
    }

    @ActivityCallback
    private void afterTreePicked(PluginCall call, ActivityResult result) {
        Uri uri = result.getData() != null ? result.getData().getData() : null;
        if (uri == null) {
            call.resolve(new JSObject()); // cancelled
            return;
        }
        String path = treeUriToPath(uri);
        if (path == null) {
            call.reject("That location can't be read as a folder. Pick a folder on internal storage or an SD card.");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("path", path);
        call.resolve(ret);
    }

    /** content://com.android.externalstorage.documents/tree/primary:Books -> /storage/emulated/0/Books */
    private String treeUriToPath(Uri uri) {
        if (!"com.android.externalstorage.documents".equals(uri.getAuthority())) return null;
        String docId = DocumentsContract.getTreeDocumentId(uri);
        String[] parts = docId.split(":", 2);
        String rel = parts.length > 1 ? parts[1] : "";
        String base = parts[0].equalsIgnoreCase("primary")
            ? Environment.getExternalStorageDirectory().getAbsolutePath()
            : "/storage/" + parts[0];
        return rel.isEmpty() ? base : base + "/" + rel;
    }
}
