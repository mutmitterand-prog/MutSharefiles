package com.transfert.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

/** Service de premier plan actif uniquement pendant les copies USB longues (empêche la mise en veille). */
public class UsbTransferService extends Service {
    private static final String CHANNEL_ID = "transfert_usb_ops";
    private static final int NOTIF_ID = 4102;
    private static final String EXTRA_TITLE = "title";
    private static final String EXTRA_DETAIL = "detail";

    public static void start(Context ctx, String title, String detail) {
        if (ctx == null) return;
        try {
            Intent i = new Intent(ctx, UsbTransferService.class);
            i.putExtra(EXTRA_TITLE, title == null ? "Transfert USB en cours" : title);
            i.putExtra(EXTRA_DETAIL, detail == null ? "Copie en arrière-plan…" : detail);
            if (Build.VERSION.SDK_INT >= 26) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
        } catch (Exception ignored) { /* autorisation arrière-plan indisponible */ }
    }

    public static void stop(Context ctx) {
        if (ctx == null) return;
        try {
            ctx.stopService(new Intent(ctx, UsbTransferService.class));
        } catch (Exception ignored) { /* ignoré */ }
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Transferts USB OTG", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("Maintient la copie de fichiers volumineux active lorsque l'écran s'éteint.");
        nm.createNotificationChannel(ch);
    }

    private Notification buildNotification(String title, String detail) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        b.setContentTitle(title)
            .setContentText(detail)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setOngoing(true)
            .setOnlyAlertOnce(true);
        return b.build();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        ensureChannel();
        String title = intent != null && intent.hasExtra(EXTRA_TITLE)
            ? intent.getStringExtra(EXTRA_TITLE)
            : "Transfert USB en cours";
        String detail = intent != null && intent.hasExtra(EXTRA_DETAIL)
            ? intent.getStringExtra(EXTRA_DETAIL)
            : "Ne débranchez pas le support…";
        Notification notif = buildNotification(title, detail);
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIF_ID, notif);
            }
        } catch (Exception ignored) { /* ignoré */ }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        try {
            if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
            else stopForeground(true);
        } catch (Exception ignored) { /* ignoré */ }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
