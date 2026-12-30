# Third-Party Notices (`desktop-ui/`)

This standalone Flutter Web desktop UI module (`desktop-ui/`) is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — see `desktop-ui/LICENSE`. The remainder of the AgentRelay repository remains under the MIT License (root `LICENSE`).

This module includes or adapts the following third-party components and assets, preserving all original copyright notices and license texts.

---

## 1. DSH Go (`ccch1mneyyy/dsh-Go`) — GNU AGPL-3.0

- **Repository**: https://github.com/ccch1mneyyy/dsh-Go
- **Pinned Commit**: `8d197d8a9f0f77bdcaf953cc5c05e514425a1032`
- **License**: GNU Affero General Public License v3.0 (full text in `desktop-ui/LICENSE`)
- **Scope Reused**: Desktop UI shell components (`app/lib/desktop/ui/*`) and theme system (`app/lib/themes/*`, `app/lib/ui/theme/*`), adapted for Flutter Web + AgentRelay WebView2 host IPC. See `desktop-ui/UPSTREAM-ATTRIBUTION.md` for the complete file-by-file modification record.
- **Excluded Assets**: None of the restricted brand marks, mascots, whale/fish artwork, or promotional graphics listed in upstream `ASSETS.md` are included. None of upstream's remote networking, Noise pairing crypto, backend host, or installer code is included.

---

## 2. PiPilot — MIT License

The upstream DSH Go theme layer and drawer color foundations derive from PiPilot and retain their original SPDX headers (`SPDX-FileCopyrightText: 2026 CikeSeven`, `SPDX-License-Identifier: MIT`):

- **Repository**: https://github.com/CikeSeven/pi_pilot
- **Copyright**: Copyright (c) 2026 CikeSeven
- **Files Retaining Notice**: `lib/theme/accent.dart`, `lib/theme/app_theme.dart`, `lib/theme/backdrop.dart`, `lib/theme/motion.dart`, `lib/theme/palette.dart`, `lib/theme/semantic_colors.dart`, `lib/theme/shapes.dart`, `lib/theme/squircle.dart`, `lib/theme/typography.dart`, `lib/views/floating_composer.dart`, `lib/views/workbench_center_pane.dart`.

```text
MIT License

Copyright (c) 2026 CikeSeven

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 3. OKLab Color Space Matrices — Public Domain

- **Author**: Björn Ottosson (2020), https://bottosson.github.io/posts/oklab/
- **License**: Public Domain / MIT
- **File**: `lib/theme/oklch.dart`

---

## 4. Noto Sans SC Variable Font — SIL Open Font License 1.1

- **Source**: https://github.com/google/fonts/tree/main/ofl/notosanssc
- **File**: `assets/fonts/NotoSansSC-Variable.ttf`
- **SHA-256**: `A3041811A78C361B1DE50F953C805E0244951C21C5BD412F7232EF0D899AF0DA`
- **License**: SIL Open Font License 1.1 (full verbatim text in `assets/fonts/OFL.txt`)
- **Purpose**: 100% offline CJK glyph rendering inside Flutter Web CanvasKit with zero runtime Google Fonts CDN requests.

---

## 5. Material Icons & Flutter Web Runtime — Apache-2.0 / BSD-3-Clause

- **Material Icons**: Copyright Google, Apache License 2.0 (bundled offline via Flutter `uses-material-design: true`).
- **Flutter SDK & CanvasKit**: Copyright The Flutter Authors, BSD-3-Clause License (bundled locally via `flutter build web --no-web-resources-cdn`).

## 6. Noto Emoji

Copyright 2013 Google LLC. SIL Open Font License 1.1, bundled under `assets/fonts/NotoEmoji-OFL.txt`. Source https://github.com/google/fonts/tree/main/ofl/notoemoji.

## 7. OpenCode desktop interaction references

The Flutter implementations of the Markdown reader and image attachment UI refer to [OpenCode](https://github.com/anomalyco/opencode/tree/b3f7f1684bdbf8eb208a9ca1099277e8aaa7855e/packages/desktop) for timeline layout, horizontal table scrolling, composer attachment chips and file-drop interaction. No OpenCode executable is included.

MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Dart markdown-7.4.0
Copyright 2012, the Dart project authors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above
      copyright notice, this list of conditions and the following
      disclaimer in the documentation and/or other materials provided
      with the distribution.
    * Neither the name of Google LLC nor the names of its
      contributors may be used to endorse or promote products derived
      from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

## Dart args-2.7.0
Copyright 2013, the Dart project authors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

    * Redistributions of source code must retain the above copyright
      notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above
      copyright notice, this list of conditions and the following
      disclaimer in the documentation and/or other materials provided
      with the distribution.
    * Neither the name of Google LLC nor the names of its
      contributors may be used to endorse or promote products derived
      from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
