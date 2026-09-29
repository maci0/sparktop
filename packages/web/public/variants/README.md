# Variant chassis images (optional)

Drop a file here named after the variant id and it appears on that node's card:

    nvidia.webp   asus.webp   dell.webp   hp.webp
    lenovo.webp   msi.webp    gigabyte.webp   acer.webp

Guidance:

- **Transparent background**, so the image sits on both light and dark surfaces.
- Roughly **2.9:1** aspect (the chassis is a wide, short box). The rendered
  height follows the image's own aspect, so anything close works.
- WebP is preferred for size. PNG works too — change the extension in
  `packages/web/src/components/VariantIcon.tsx` (`photoUrl`) if you use one.

The eight images currently here were produced with `scripts/split-variants.py`,
which trims each source to the chassis and writes a 320px-wide WebP. Together
they come to about 81 KB and are lazy-loaded.

A checkout without imagery still builds, but a variant listed in `HAS_PHOTO` in
`packages/web/src/components/VariantIcon.tsx` whose file is missing renders a
broken image: there is no drawn fallback. Remove the entry from `HAS_PHOTO` for
any variant you ship no image for, and that card shows no chassis at all.

Note that these are manufacturer product photographs. If you fork this project
for redistribution, check that you are comfortable with that.
