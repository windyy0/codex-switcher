//! Codex Switcher - Multi-account manager for Codex CLI

pub mod account_health;
pub mod api;
#[cfg(desktop)]
pub mod app_menu;
pub mod auth;
pub mod commands;
#[cfg(desktop)]
pub mod floating;
pub mod i18n;
#[cfg(target_os = "windows")]
pub mod taskbar_widget;
#[cfg(desktop)]
pub mod tray;
pub mod types;
pub mod web;
#[cfg(target_os = "windows")]
pub mod windows_taskbar;

#[cfg(target_os = "macos")]
use tauri::Emitter;

use commands::{
    ack_close_behavior_prompt, add_account_from_file, add_api_account, cancel_login,
    check_codex_processes, close_main_window, complete_close_behavior, complete_login,
    delete_account, detect_local_auth_json, export_accounts_full_encrypted_file,
    export_accounts_slim_text, get_account_usage_stats, get_active_account_info,
    get_api_account_config, get_app_language, get_app_settings, get_codex_reopen_info,
    get_dock_display_mode, get_masked_account_ids, get_usage, import_accounts_full_encrypted_file,
    import_accounts_slim_text, kill_codex_processes, list_accounts, open_main_window,
    refresh_account_metadata, refresh_all_accounts_usage, rename_account,
    reopen_closed_codex_desktop, report_account_deactivation_email, report_oauth_page_error,
    report_usage, set_account_disabled, set_api_account_config, set_app_language, set_app_settings,
    set_dock_display_mode, set_masked_account_ids, start_login, switch_account, warmup_account,
    warmup_all_accounts,
};
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    let quit_on_start = windows_taskbar::is_quit_request(std::env::args());
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        // Must be registered before every other plugin so a second desktop
        // process cannot race the account/config transaction files.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            #[cfg(target_os = "windows")]
            {
                windows_taskbar::handle_forwarded_launch(app, _args);
                return;
            }
            #[cfg(not(target_os = "windows"))]
            commands::restore_main_window(app);
        }));
        builder = builder.plugin(
            tauri_plugin_window_state::Builder::new()
                .with_filter(|label| label == "main")
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        );
    }

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .setup(move |app| {
            #[cfg(target_os = "windows")]
            if quit_on_start {
                app.handle().exit(0);
                return Ok(());
            }
            {
                let _transition_guard =
                    commands::lock_account_transition().map_err(std::io::Error::other)?;
            }
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                app_menu::setup(app.handle())?;
                #[cfg(target_os = "windows")]
                if let Some(window) = tauri::Manager::get_webview_window(app, "main") {
                    // The window-state plugin restores the geometry during creation.
                    window.show()?;
                    let _ = window.set_focus();
                }
                tray::setup(app.handle())?;
                floating::setup(app.handle())?;
                #[cfg(target_os = "windows")]
                {
                    taskbar_widget::setup(app.handle());
                    windows_taskbar::setup();
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    #[cfg(target_os = "macos")]
                    if commands::should_prompt_for_close_behavior() {
                        let payload = commands::window::next_close_behavior_prompt_payload();
                        let app_handle = tauri::Manager::app_handle(window);
                        commands::window::schedule_close_behavior_prompt_fallback(
                            app_handle.clone(),
                            payload.request_id,
                        );
                        let _ =
                            window.emit(commands::window::CLOSE_BEHAVIOR_REQUESTED_EVENT, payload);
                        return;
                    }
                    commands::schedule_hide_main_window(tauri::Manager::app_handle(window).clone());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::open_codex_app,
            // Account management
            list_accounts,
            get_active_account_info,
            detect_local_auth_json,
            add_account_from_file,
            add_api_account,
            switch_account,
            set_api_account_config,
            get_api_account_config,
            delete_account,
            rename_account,
            set_account_disabled,
            export_accounts_slim_text,
            import_accounts_slim_text,
            export_accounts_full_encrypted_file,
            import_accounts_full_encrypted_file,
            // Masked accounts
            get_masked_account_ids,
            set_masked_account_ids,
            // OAuth
            start_login,
            complete_login,
            cancel_login,
            report_oauth_page_error,
            report_account_deactivation_email,
            // Usage
            get_usage,
            get_account_usage_stats,
            refresh_account_metadata,
            refresh_all_accounts_usage,
            warmup_account,
            warmup_all_accounts,
            // Process detection
            check_codex_processes,
            get_codex_reopen_info,
            kill_codex_processes,
            reopen_closed_codex_desktop,
            // Tray integration
            open_main_window,
            close_main_window,
            report_usage,
            tray::take_pending_tray_switch_request,
            tray::switch_account_from_tray,
            get_dock_display_mode,
            set_dock_display_mode,
            complete_close_behavior,
            ack_close_behavior_prompt,
            get_app_language,
            set_app_language,
            get_app_settings,
            set_app_settings,
            floating::set_floating_bounds,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                commands::restore_main_window(_app);
            }
        });
}
