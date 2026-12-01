# <img src="docs/images/icon.png" width="36" height="36" align="absmiddle" alt="PenpaAnywhere" /> PenpaAnywhere

[English](README.md) | [简体中文](README.zh-CN.md) | 日本語

Windows、macOS、Android、Web で [Penpa+](https://github.com/swaroopg92/penpa-edit) をフローティング透過オーバーレイとして使えます。

![PenpaAnywhere](docs/images/ja/cover-01-hero-multiplatform.png)

## 機能

- ウィンドウ、画像、画面キャプチャへの透過重ね表示
- 斜めに撮影・傾いた問題に合わせた4点透視アライメント
- 背面ウィンドウへの吸着・追従
- 複数盤面とレイヤー管理
- 対応パズルリンクのクイック起動
- ダイナミックカラーテーマとカスタム CSS
- 進捗と設定の自動保存
- 多言語 (i18n) 対応
- その他

## プレビュー

| 透視アライメント | デスクトップ透過重ね |
| :---: | :---: |
| ![透視アライメント](docs/images/ja/cover-02-perspective-homography.png) | ![デスクトップ透過重ね](docs/images/ja/cover-03-desktop-overlay.png) |

## ビルドと実行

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

## ライセンス

[MIT License](LICENSE)
