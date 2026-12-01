#  PenpaAnywhere

English | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

Use [Penpa+](https://github.com/swaroopg92/penpa-edit) in a floating overlay on Windows, macOS, Android, and Web.

![PenpaAnywhere](docs/images/en/cover-01-hero-multiplatform.png)

## Features

- Transparent overlay over windows, images, and screen capture
- Perspective alignment for tilted or skewed puzzles
- Attach to underlying windows
- Multi-grid and layer management
- Quick open supported puzzle links
- Dynamic theming and custom CSS
- Auto-save progress and settings
- i18n support
- And more

## Showcase

|                            Perspective Alignment                            |                         Desktop Overlay                         |
| :--------------------------------------------------------------------------: | :-------------------------------------------------------------: |
| ![Perspective Alignment](docs/images/en/cover-02-perspective-homography.png) | ![Desktop Overlay](docs/images/en/cover-03-desktop-overlay.png) |

## Quick Start

```bash
git submodule update --init --recursive
pnpm install
pnpm run sync:penpa

# Web
pnpm run dev
pnpm run build

# Windows / macOS
pnpm run tauri:dev
pnpm run tauri:build

# Android
pnpm run android:prepare
cd android && ./gradlew assembleDebug
```

## License

[MIT License](LICENSE)
