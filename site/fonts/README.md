Fonts used by the site, served from here so no font request goes to a third party.
Latin subsets from Google Fonts; all under the SIL Open Font License 1.1 (https://openfontlicense.org).

- spectral-600.woff2: Spectral SemiBold, by Production Type
- hanken-grotesk.woff2: Hanken Grotesk (variable, 300-800), by Hanken Design Co.
- work-sans.woff2: Work Sans (variable, 400-700), by Wei Huang

Trimmed for size (108 KB -> 73 KB) with fonttools, keeping every character the Google subsets had:
weights limited to what the CSS uses, hinting and unused opt-in features (fractions, swashes) removed.

    fonttools varLib.instancer hanken-grotesk.woff2 wght=300:800 -o hanken.woff2   # work-sans: wght=400:700
    pyftsubset <font>.woff2 --unicodes="U+0020-007E,U+00A0-00FF,U+0102-0103,U+0131,U+0152-0153,U+0160-0161,U+0178,U+017D-017E,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0300-0304,U+0308-0309,U+0323,U+1EA0-1EF9,U+200B,U+2013-2014,U+2018-201A,U+201C-201E,U+2020-2022,U+2026,U+2030,U+2032-2033,U+2039-203A,U+2044,U+20AC,U+2122,U+2190-2193,U+2197,U+2212,U+2215,U+2009" \
      --layout-features='kern,liga,clig,calt,ccmp,locl,mark,mkmk,tnum,lnum,pnum,rvrn' \
      --no-hinting --desubroutinize --flavor=woff2 --output-file=<font>.woff2

A character outside this set (Chinese, Tamil, ...) falls back to the system font, as before.
