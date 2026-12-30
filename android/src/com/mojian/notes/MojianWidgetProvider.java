package com.mojian.notes;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.widget.RemoteViews;

import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.Locale;

public class MojianWidgetProvider extends AppWidgetProvider {
    public static final String PREFS_NAME = "mojian_widget";

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        for (int appWidgetId : appWidgetIds) {
            updateAppWidget(context, appWidgetManager, appWidgetId);
        }
    }

    public static void refreshAll(Context context) {
        AppWidgetManager mgr = AppWidgetManager.getInstance(context);
        int[] ids = mgr.getAppWidgetIds(new ComponentName(context, MojianWidgetProvider.class));
        for (int id : ids) updateAppWidget(context, mgr, id);
    }

    static void updateAppWidget(Context context, AppWidgetManager mgr, int widgetId) {
        SharedPreferences sp = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        int words = sp.getInt("words", 0);
        int goal = Math.max(100, sp.getInt("goal", 2000));
        int streak = sp.getInt("streak", 0);
        String lastTitle = sp.getString("lastTitle", "继续写作");
        Calendar calendar = Calendar.getInstance();
        Date today = calendar.getTime();
        SimpleDateFormat dayFormat = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        String todayKey = dayFormat.format(today);
        calendar.add(Calendar.DAY_OF_MONTH, -1);
        String yesterdayKey = dayFormat.format(calendar.getTime());
        String savedDayKey = sp.getString("dayKey", "");
        if (!savedDayKey.isEmpty() && !todayKey.equals(savedDayKey)) {
            words = 0;
            if (!yesterdayKey.equals(savedDayKey)) streak = 0;
        }
        String dateTag = new SimpleDateFormat("MM/dd", Locale.US).format(today);

        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_mojian);
        views.setTextViewText(R.id.widget_date, dateTag);
        views.setTextViewText(R.id.widget_words, String.format(Locale.US, "%,d", words));
        views.setTextViewText(R.id.widget_goal, String.format(Locale.US, "/ %,d 字 · 连续 %d 天", goal, streak));
        String shortTitle = lastTitle == null || lastTitle.isEmpty() ? "继续写作" :
                (lastTitle.length() > 12 ? lastTitle.substring(0, 12) + "…" : lastTitle);
        views.setTextViewText(R.id.widget_continue_btn, "续写 · " + shortTitle);

        Intent contIntent = new Intent(context, MainActivity.class);
        contIntent.setAction(Intent.ACTION_VIEW);
        contIntent.setData(Uri.parse("mojian://open?action=continue"));
        contIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent contPi = PendingIntent.getActivity(
                context, 101, contIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent ideaIntent = new Intent(context, MainActivity.class);
        ideaIntent.setAction(Intent.ACTION_VIEW);
        ideaIntent.setData(Uri.parse("mojian://open?view=ideas"));
        ideaIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent ideaPi = PendingIntent.getActivity(
                context, 102, ideaIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        views.setOnClickPendingIntent(R.id.widget_continue_btn, contPi);
        views.setOnClickPendingIntent(R.id.widget_root, contPi);
        views.setOnClickPendingIntent(R.id.widget_idea_btn, ideaPi);

        mgr.updateAppWidget(widgetId, views);
    }
}
