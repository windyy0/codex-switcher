use super::{send_windows_ctrl_q, WindowsQuitWindow};
use windows::Win32::Foundation::HWND;

#[test]
fn hidden_main_window_wins_over_visible_utility_window() {
    let main = HWND(1 as _);
    let helper = HWND(2 as _);
    let candidates = WindowsQuitWindow {
        pid: 42,
        visible: Some((30, helper)),
        hidden: Some((200, main)),
    };
    assert_eq!(candidates.best_window(), Some(main));
}

#[test]
fn equally_ranked_windows_prefer_the_visible_one() {
    let visible = HWND(1 as _);
    let hidden = HWND(2 as _);
    let candidates = WindowsQuitWindow {
        pid: 42,
        visible: Some((200, visible)),
        hidden: Some((200, hidden)),
    };
    assert_eq!(candidates.best_window(), Some(visible));
}

#[test]
fn visible_main_window_wins_over_higher_scoring_hidden_prewarm() {
    let main = HWND(1 as _);
    let prewarm = HWND(2 as _);
    let candidates = WindowsQuitWindow {
        pid: 42,
        visible: Some((180, main)),
        hidden: Some((200, prewarm)),
    };
    assert_eq!(candidates.best_window(), Some(main));
}

#[test]
fn invalid_target_never_receives_global_quit_input() {
    assert!(!send_windows_ctrl_q(HWND::default(), std::process::id(),));
}

#[test]
fn failed_application_activation_does_not_send_quit_input() {
    assert!(!super::request_windows_app_quit_with_activation(0, || Err(
        "activation failed".into()
    ),));
}

#[test]
fn application_activation_rejects_an_uncaptured_process() {
    assert!(super::desktop_reopen::activate_running_windows_desktop(std::process::id()).is_err());
}

#[test]
#[ignore = "requires CODEX_SWITCHER_ELECTRON_TEST_EXE and an interactive Windows desktop"]
fn electron_hidden_window_requires_application_activation_for_quit() {
    use std::os::windows::process::CommandExt;
    use std::process::{Child, Command};
    use std::time::{Duration, Instant};

    struct Fixture {
        child: Child,
        directory: std::path::PathBuf,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::write(self.directory.join("stop"), "");
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline {
                if self.child.try_wait().ok().flatten().is_some() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
    fn wait_state(directory: &std::path::Path, phase: &str) -> serde_json::Value {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(contents) = std::fs::read(directory.join("state.json")) {
                if let Ok(state) = serde_json::from_slice::<serde_json::Value>(&contents) {
                    if state["phase"] == phase {
                        return state;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("Electron fixture did not reach {phase}");
    }
    let runtime = std::env::var_os("CODEX_SWITCHER_ELECTRON_TEST_EXE")
        .expect("provide a standalone Electron runtime for this opt-in test");
    let script =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("windows/electron-quit-probe.cjs");
    let directory = std::env::temp_dir().join(format!("codex-quit-probe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&directory).unwrap();
    let fixture = Fixture {
        child: Command::new(&runtime)
            .creation_flags(super::CREATE_NO_WINDOW)
            .env_remove("ELECTRON_RUN_AS_NODE")
            .arg(&script)
            .arg(&directory)
            .spawn()
            .unwrap(),
        directory,
    };
    wait_state(&fixture.directory, "hidden");
    let pid = fixture.child.id();
    let mut windows = WindowsQuitWindow {
        pid,
        visible: None,
        hidden: None,
    };
    unsafe {
        windows::Win32::UI::WindowsAndMessaging::EnumWindows(
            Some(super::find_windows_quit_window),
            windows::Win32::Foundation::LPARAM((&mut windows as *mut WindowsQuitWindow) as isize),
        )
        .unwrap();
        let _ = windows::Win32::UI::WindowsAndMessaging::ShowWindowAsync(
            windows.best_window().unwrap(),
            windows::Win32::UI::WindowsAndMessaging::SW_RESTORE,
        );
    }
    let raw_input = super::request_windows_quit_after_activation(pid);
    std::thread::sleep(Duration::from_millis(300));
    let state: serde_json::Value =
        serde_json::from_slice(&std::fs::read(fixture.directory.join("state.json")).unwrap())
            .unwrap();
    eprintln!("raw Win32 restore: input_accepted={raw_input}, state={state}");
    assert!(
        raw_input,
        "the old path must accept input while ignoring the quit accelerator"
    );
    assert_eq!(
        state["quitCount"], 0,
        "raw restore must reproduce the missing quit accelerator"
    );

    assert!(super::request_windows_app_quit_with_activation(pid, || {
        let mut activation = Command::new(&runtime)
            .creation_flags(super::CREATE_NO_WINDOW)
            .env_remove("ELECTRON_RUN_AS_NODE")
            .arg(&script)
            .arg(&fixture.directory)
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(status) = activation.try_wait().unwrap() {
                assert!(status.success());
                break;
            }
            if Instant::now() >= deadline {
                let _ = activation.kill();
                let _ = activation.wait();
                return Err("Electron fixture activation timed out".into());
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        wait_state(&fixture.directory, "activated");
        let mut candidates = WindowsQuitWindow {
            pid,
            visible: None,
            hidden: None,
        };
        unsafe {
            windows::Win32::UI::WindowsAndMessaging::EnumWindows(
                Some(super::find_windows_quit_window),
                windows::Win32::Foundation::LPARAM(
                    (&mut candidates as *mut WindowsQuitWindow) as isize,
                ),
            )
            .unwrap();
        }
        let visible_score = candidates
            .visible
            .expect("fixture main window must be visible")
            .0;
        let prewarm_hwnd = candidates
            .hidden
            .expect("fixture prewarm window must be hidden")
            .1;
        // Reproduce the native styles from the user's log. Electron's
        // setSkipTaskbar uses shell APIs and does not set WS_EX_APPWINDOW.
        let ex_style = unsafe {
            windows::Win32::UI::WindowsAndMessaging::GetWindowLongW(
                prewarm_hwnd,
                windows::Win32::UI::WindowsAndMessaging::GWL_EXSTYLE,
            )
        };
        let _ = unsafe {
            windows::Win32::UI::WindowsAndMessaging::SetWindowLongW(
                prewarm_hwnd,
                windows::Win32::UI::WindowsAndMessaging::GWL_EXSTYLE,
                ex_style | windows::Win32::UI::WindowsAndMessaging::WS_EX_APPWINDOW.0 as i32,
            )
        };
        let mut class = [0u16; 64];
        let class_len = unsafe {
            windows::Win32::UI::WindowsAndMessaging::GetClassNameW(prewarm_hwnd, &mut class)
        } as usize;
        let hidden_score =
            super::windows_quit_window_score(prewarm_hwnd, &class[..class_len]).unwrap();
        assert!(hidden_score > visible_score, "fixture must reproduce competing scores: hidden={hidden_score}, visible={visible_score}");
        Ok(())
    },));
    assert_eq!(
        wait_state(&fixture.directory, "quit-received")["quitCount"],
        1
    );
}

// This test briefly foregrounds a window owned by the test process. Keep it
// opt-in so routine tests do not disturb the user's desktop. No installed
// Codex instance is targeted, even when Codex is running beside the tests.
#[test]
#[ignore = "requires an interactive Windows desktop; briefly foregrounds a test window"]
fn native_hidden_window_receives_real_ctrl_q() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};
    use windows::{
        core::w,
        Win32::{
            Foundation::{HINSTANCE, LPARAM, LRESULT, WPARAM},
            System::LibraryLoader::GetModuleHandleW,
            UI::{
                Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_Q},
                WindowsAndMessaging::{
                    CreateAcceleratorTableW, CreateWindowExW, DefWindowProcW,
                    DestroyAcceleratorTable, DestroyWindow, DispatchMessageW, GetForegroundWindow,
                    GetGUIThreadInfo, GetWindowThreadProcessId, IsWindowVisible, PeekMessageW,
                    RegisterClassW, SetForegroundWindow, ShowWindow, TranslateAcceleratorW,
                    TranslateMessage, UnregisterClassW, ACCEL, FCONTROL, FVIRTKEY, GUITHREADINFO,
                    HACCEL, MSG, PM_REMOVE, SW_RESTORE, WM_COMMAND, WM_KEYUP, WNDCLASSW,
                    WS_EX_APPWINDOW, WS_OVERLAPPEDWINDOW,
                },
            },
        },
    };

    static CTRL_Q_RECEIVED: AtomicBool = AtomicBool::new(false);
    static CTRL_RELEASED: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn window_proc(
        hwnd: HWND,
        message: u32,
        key: WPARAM,
        param: LPARAM,
    ) -> LRESULT {
        // TranslateAccelerator sends WM_COMMAND with HIWORD=1. Verify the
        // quit accelerator itself, not just receipt of a Q message.
        if message == WM_COMMAND && key.0 == ((1 << 16) | 42) {
            CTRL_Q_RECEIVED.store(GetKeyState(VK_CONTROL.0 as i32) < 0, Ordering::SeqCst);
        }
        if message == WM_KEYUP && key.0 == VK_CONTROL.0 as usize {
            CTRL_RELEASED.store(GetKeyState(VK_CONTROL.0 as i32) >= 0, Ordering::SeqCst);
        }
        DefWindowProcW(hwnd, message, key, param)
    }

    struct TestWindow {
        hwnd: HWND,
        accelerator: HACCEL,
        instance: HINSTANCE,
        previous_foreground: HWND,
    }

    impl Drop for TestWindow {
        fn drop(&mut self) {
            unsafe {
                let _ = DestroyWindow(self.hwnd);
                let _ = DestroyAcceleratorTable(self.accelerator);
                let _ = UnregisterClassW(w!("Chrome_WidgetWin_1"), self.instance);
                let _ = SetForegroundWindow(self.previous_foreground);
            }
        }
    }

    CTRL_Q_RECEIVED.store(false, Ordering::SeqCst);
    CTRL_RELEASED.store(false, Ordering::SeqCst);
    let instance = HINSTANCE(unsafe { GetModuleHandleW(None) }.unwrap().0);
    let class = WNDCLASSW {
        hInstance: instance,
        lpszClassName: w!("Chrome_WidgetWin_1"),
        lpfnWndProc: Some(window_proc),
        ..Default::default()
    };
    assert_ne!(unsafe { RegisterClassW(&class) }, 0);
    let window = TestWindow {
        hwnd: unsafe {
            CreateWindowExW(
                WS_EX_APPWINDOW,
                w!("Chrome_WidgetWin_1"),
                w!("Codex quit regression test"),
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                160,
                120,
                None,
                None,
                instance,
                None,
            )
        }
        .unwrap(),
        accelerator: unsafe {
            CreateAcceleratorTableW(&[ACCEL {
                fVirt: FVIRTKEY | FCONTROL,
                key: VK_Q.0,
                cmd: 42,
            }])
        }
        .unwrap(),
        instance,
        previous_foreground: unsafe { GetForegroundWindow() },
    };
    assert!(!unsafe { IsWindowVisible(window.hwnd) }.as_bool());
    let _ = unsafe { ShowWindow(window.hwnd, SW_RESTORE) };

    let sender =
        std::thread::spawn(|| super::request_windows_quit_after_activation(std::process::id()));
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(3) {
        let mut message = MSG::default();
        while unsafe { PeekMessageW(&mut message, None, 0, 0, PM_REMOVE) }.as_bool() {
            unsafe {
                if TranslateAcceleratorW(window.hwnd, window.accelerator, &message) == 0 {
                    let _ = TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
            }
        }
        if sender.is_finished() && CTRL_RELEASED.load(Ordering::SeqCst) {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let sent = sender.join().unwrap();
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    let thread = unsafe { GetWindowThreadProcessId(window.hwnd, None) };
    let query = unsafe { GetGUIThreadInfo(thread, &mut info) };
    assert!(sent, "hidden window activation failed: foreground={:?}, target={:?}, visible={}, GUI={:?}, active={:?}, focus={:?}, flags={:?}", unsafe { GetForegroundWindow() }, window.hwnd, unsafe { IsWindowVisible(window.hwnd) }.as_bool(), query, info.hwndActive, info.hwndFocus, info.flags);
    assert!(
        CTRL_Q_RECEIVED.load(Ordering::SeqCst),
        "the Ctrl+Q quit accelerator must run with Ctrl pressed"
    );
    assert!(
        CTRL_RELEASED.load(Ordering::SeqCst),
        "Ctrl must be released after quitting"
    );
}
