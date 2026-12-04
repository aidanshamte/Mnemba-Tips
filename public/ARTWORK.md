# Mnemba Tips original artwork

`football-night.png`, `football-night-768.webp`, `football-night-1536.webp`:
original AI-generated artwork created with the built-in image generation tool
on 2026-09-11. This illustrates a generic stadium, not a real venue or fixture.
The original PNG is retained; WebP variants use 84% quality at 768/1536 pixels.

Prompt: Create a cinematic original football stadium illustration for the
Mnemba Tips football intelligence website hero. Wide landscape 1536x1024.
Deep midnight navy sky, atmospheric stadium floodlights, luminous emerald
green pitch, restrained golden sunlight at the horizon. Dramatic low viewpoint
from near the corner flag with a beautifully textured unbranded football in
the lower right foreground. Right half holds the ball, pitch and architectural
detail; left half remains dark navy with subtle atmosphere, suitable for white
headline overlay. Premium realistic 3D sports editorial artwork. No text,
no logos, no specific real club, no real stadium, no watermark.

`basketball-arena.png` (master, 2172×724), `basketball-arena-1448.webp`,
`basketball-arena-2172.webp`, `basketball-arena-mobile.webp`: generated (AI) artwork supplied by
the site owner on 2026-12-04. It is an illustration, not a photograph of a real arena, team,
game or player, and contains no text or logos. WebP variants (quality 78; a right-hand crop
of the hoop and ball for phones) are produced by `scripts/brand/build-basketball-art.mjs`.
It replaces the earlier hand-drawn vector arena of the same date.

Team badges, when supplied, remain provider-hosted. Missing or failed badges
show neutral initials, not invented club crests. Source links are retained on
match pages.

## Mnemba Tips logo

`brand/mnemba-tips-logo-master.png` (repository root, not served) is the approved
Mnemba Tips logo master, 2172×724 RGBA, SHA-256
`050067ce3a6731404fa195ede6886b32c5d774d7e71a6cc1dd7cb55ff3eb360b`.
Every file in `public/brand/` and `public/favicon.ico` is generated from it by
`scripts/brand/build-logo-assets.mjs`. Derivatives are trimmed, isolated, padded and
resized only; the artwork is never redrawn or recoloured. The compact emblem is the
ball, "M", ribbons, arrow and target with the underline swoosh and wordmark masked out.
On navy or dark surfaces the logo sits on a light plate (`--mt-color-logo-plate`).
