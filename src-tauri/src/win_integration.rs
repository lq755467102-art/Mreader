use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsIntegrationStatus {
    pub supported: bool,
    pub exe_path: String,
    pub dir_context_new: bool,
    pub shell_new_md: bool,
    pub file_context_open: bool,
    pub associate_md: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsIntegrationOptions {
    pub dir_context_new: bool,
    pub shell_new_md: bool,
    pub file_context_open: bool,
    pub associate_md: bool,
}

#[cfg(windows)]
mod imp {
    use super::{WindowsIntegrationOptions, WindowsIntegrationStatus};
    use windows_sys::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
    use winreg::enums::*;
    use winreg::RegKey;

    const DIR_BG_KEY: &str = r"Software\Classes\Directory\Background\shell\MreaderNewMd";
    const DIR_ITEM_KEY: &str = r"Software\Classes\Directory\shell\MreaderNewMd";
    const FILE_OPEN_KEY: &str = r"Software\Classes\*\shell\OpenWithMreader";
    const MD_EXT_KEY: &str = r"Software\Classes\.md";
    const MD_SHELLNEW_KEY: &str = r"Software\Classes\.md\ShellNew";
    const MD_PROGID: &str = "Mreader.Markdown";
    const MD_PROGID_KEY: &str = r"Software\Classes\Mreader.Markdown";

    fn current_exe_str() -> Result<String, String> {
        let exe = std::env::current_exe().map_err(|e| format!("无法获取当前程序路径: {}", e))?;
        Ok(exe.to_string_lossy().to_string())
    }

    fn notify_shell() {
        unsafe {
            SHChangeNotify(SHCNE_ASSOCCHANGED as i32, SHCNF_IDLIST, std::ptr::null(), std::ptr::null());
        }
    }

    pub fn get_status() -> WindowsIntegrationStatus {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let exe_path = current_exe_str().unwrap_or_default();

        let dir_context_new = hkcu.open_subkey(DIR_BG_KEY).is_ok();
        let file_context_open = hkcu.open_subkey(FILE_OPEN_KEY).is_ok();
        let shell_new_md = hkcu
            .open_subkey(MD_SHELLNEW_KEY)
            .and_then(|k| k.get_value::<String, _>("NullFile"))
            .is_ok();
        let associate_md = hkcu
            .open_subkey(MD_EXT_KEY)
            .and_then(|k| k.get_value::<String, _>(""))
            .map(|v| v == MD_PROGID || v.to_lowercase().contains("mreader"))
            .unwrap_or(false);

        WindowsIntegrationStatus {
            supported: true,
            exe_path,
            dir_context_new,
            shell_new_md,
            file_context_open,
            associate_md,
        }
    }

    pub fn apply(options: WindowsIntegrationOptions) -> Result<WindowsIntegrationStatus, String> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let exe = current_exe_str()?;
        let icon_val = format!("\"{}\",0", exe);

        // 1. Directory background & folder right-click -> "用 Mreader 新建 Markdown 文档"
        if options.dir_context_new {
            let (bg, _) = hkcu
                .create_subkey(DIR_BG_KEY)
                .map_err(|e| format!("写入文件夹右键菜单失败: {}", e))?;
            let _ = bg.set_value("", &"用 Mreader 新建 Markdown 文档");
            let _ = bg.set_value("Icon", &icon_val);
            let (bg_cmd, _) = hkcu
                .create_subkey(format!(r"{}\command", DIR_BG_KEY))
                .map_err(|e| format!("写入文件夹右键命令失败: {}", e))?;
            let _ = bg_cmd.set_value("", &format!("\"{}\" --new-in \"%V\"", exe));

            let (dir, _) = hkcu
                .create_subkey(DIR_ITEM_KEY)
                .map_err(|e| format!("写入目录项右键菜单失败: {}", e))?;
            let _ = dir.set_value("", &"用 Mreader 新建 Markdown 文档");
            let _ = dir.set_value("Icon", &icon_val);
            let (dir_cmd, _) = hkcu
                .create_subkey(format!(r"{}\command", DIR_ITEM_KEY))
                .map_err(|e| format!("写入目录项右键命令失败: {}", e))?;
            let _ = dir_cmd.set_value("", &format!("\"{}\" --new-in \"%1\"", exe));
        } else {
            let _ = hkcu.delete_subkey_all(DIR_BG_KEY);
            let _ = hkcu.delete_subkey_all(DIR_ITEM_KEY);
        }

        // 2. ProgID definition for Mreader Markdown
        if options.shell_new_md || options.associate_md {
            let (prog, _) = hkcu
                .create_subkey(MD_PROGID_KEY)
                .map_err(|e| format!("写入 Markdown 文档类型失败: {}", e))?;
            let _ = prog.set_value("", &"Markdown 文档");
            let (prog_icon, _) = hkcu
                .create_subkey(format!(r"{}\DefaultIcon", MD_PROGID_KEY))
                .map_err(|e| format!("写入图标关联失败: {}", e))?;
            let _ = prog_icon.set_value("", &icon_val);
            let (prog_cmd, _) = hkcu
                .create_subkey(format!(r"{}\shell\open\command", MD_PROGID_KEY))
                .map_err(|e| format!("写入打开命令失败: {}", e))?;
            let _ = prog_cmd.set_value("", &format!("\"{}\" \"%1\"", exe));
        }

        // 3. Explorer "New" submenu -> Markdown 文档 (.md)
        if options.shell_new_md {
            let (ext_key, _) = hkcu
                .create_subkey(MD_EXT_KEY)
                .map_err(|e| format!("写入 .md 键失败: {}", e))?;
            // Ensure .md has a friendly ProgID so Explorer shows "Markdown 文档" in New menu
            let existing: String = ext_key.get_value("").unwrap_or_default();
            if existing.is_empty() || options.associate_md {
                let _ = ext_key.set_value("", &MD_PROGID);
            }
            let (sn, _) = hkcu
                .create_subkey(MD_SHELLNEW_KEY)
                .map_err(|e| format!("写入 ShellNew 失败: {}", e))?;
            let _ = sn.set_value("NullFile", &"");
        } else {
            if let Ok(sn) = hkcu.open_subkey_with_flags(MD_SHELLNEW_KEY, KEY_SET_VALUE) {
                let _ = sn.delete_value("NullFile");
            }
            let _ = hkcu.delete_subkey(MD_SHELLNEW_KEY);
        }

        // 4. Explicit .md default ProgID binding in HKCU
        if options.associate_md {
            let (ext_key, _) = hkcu
                .create_subkey(MD_EXT_KEY)
                .map_err(|e| format!("写入 .md 默认关联失败: {}", e))?;
            let _ = ext_key.set_value("", &MD_PROGID);
            let (open_with, _) = hkcu
                .create_subkey(format!(r"{}\OpenWithProgids", MD_EXT_KEY))
                .map_err(|e| format!("写入 OpenWithProgids 失败: {}", e))?;
            let _ = open_with.set_value(MD_PROGID, &"");
        } else if let Ok(ext_key) = hkcu.open_subkey_with_flags(MD_EXT_KEY, KEY_READ | KEY_SET_VALUE) {
            let cur: String = ext_key.get_value("").unwrap_or_default();
            if cur == MD_PROGID && !options.shell_new_md {
                let _ = ext_key.delete_value("");
            }
        }

        // 5. File right-click -> "用 Mreader 打开"
        if options.file_context_open {
            let (fk, _) = hkcu
                .create_subkey(FILE_OPEN_KEY)
                .map_err(|e| format!("写入文件右键菜单失败: {}", e))?;
            let _ = fk.set_value("", &"用 Mreader 打开");
            let _ = fk.set_value("Icon", &icon_val);
            let (fk_cmd, _) = hkcu
                .create_subkey(format!(r"{}\command", FILE_OPEN_KEY))
                .map_err(|e| format!("写入文件右键命令失败: {}", e))?;
            let _ = fk_cmd.set_value("", &format!("\"{}\" \"%1\"", exe));
        } else {
            let _ = hkcu.delete_subkey_all(FILE_OPEN_KEY);
        }

        notify_shell();
        Ok(get_status())
    }
}

#[cfg(not(windows))]
mod imp {
    use super::{WindowsIntegrationOptions, WindowsIntegrationStatus};

    pub fn get_status() -> WindowsIntegrationStatus {
        WindowsIntegrationStatus {
            supported: false,
            exe_path: String::new(),
            dir_context_new: false,
            shell_new_md: false,
            file_context_open: false,
            associate_md: false,
        }
    }

    pub fn apply(_options: WindowsIntegrationOptions) -> Result<WindowsIntegrationStatus, String> {
        Ok(get_status())
    }
}

pub fn get_status() -> WindowsIntegrationStatus {
    imp::get_status()
}

pub fn apply(options: WindowsIntegrationOptions) -> Result<WindowsIntegrationStatus, String> {
    imp::apply(options)
}
