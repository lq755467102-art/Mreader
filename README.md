# Mreader

源码仓库：https://github.com/lq755467102-art/Mreader

轻量的 Windows / Mac 文档阅读和编辑工具。Markdown 打开后直接排版；新建文档，或从资源管理器右键新建，会直接进入左侧编辑、右侧预览的分栏界面。

## 能打开什么

- Markdown：阅读、分栏实时预览、专注编辑。支持标题目录、公式、代码高亮、任务清单；流程图在需要时才加载。
- 文本、代码、JSON、YAML、日志：阅读或编辑，自动识别常见中文编码。
- CSV / TSV：筛选、排序、改单元格、增删行列，可复制成 Markdown 或另存 xlsx。
- xlsx / xls / ods：读取并做基础单元格编辑，保存为 xlsx。
- PDF、常见图片、docx：轻量查看。PPT 不内置重型渲染，用系统默认程序打开。

已有文件默认阅读。空文件和新建文档直接进入编辑。

## Windows 右键新建

安装包会写入当前用户的右键菜单，不需要管理员：

- 文件夹空白处右键「用 Mreader 新建 Markdown 文档」：打开软件并进入分栏编辑，保存到这个文件夹。
- 资源管理器「新建」里出现「Markdown 文档」。双击空的 `.md` 也会直接进入编辑。
- 文件右键「用 Mreader 打开」。

也可以在软件里打开「Windows 右键菜单与默认打开器」，勾选后立即生效。若要把 `.md` 设成默认程序，点「打开 Windows 默认应用设置」。

## 在 Windows 上打包

需要 Node.js 20+、Rust 稳定版，以及 Visual Studio Build Tools（或本机 Visual Studio 附带的 MSVC + Windows 10 SDK，脚本会自动探测并处理长路径缓存）。

```powershell
cd Mreader
npm install
npm test
npm run build:win
```

打包完成后，安装包（`Mreader_1.0.0_x64-setup.exe`）与独立程序（`Mreader.exe`）会输出到 `Mreader/release/`。

开发调试：

```powershell
npm run dev
```

## Mac 打包

在 Mac 上运行 `npm run build:mac`，产物为 dmg。也可以在 GitHub 仓库的 Actions 里手动运行「Build Mreader」，同时打出 Windows 和 Mac 版本。
