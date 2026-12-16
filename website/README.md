# AI CMS marketing website

A static, dependency-free landing page for AI CMS: `index.html` plus two demo screenshots in `img/`.

- **Prices and plan limits** live in the `PLANS`, `ROWS` and `ADDONS` lists at the top of the `<script>` in `index.html`. The pricing cards, the comparison table and the add-ons are drawn from them, so a price change is one edit.
- **Calls to action** point to `/admin/signup` and `/admin/login`, so the page works as-is when served from the same host as the CMS. Change those links if the site lives on its own domain.
- To preview: open `index.html` in a browser, or `npx serve website`.
- To host: upload the folder to any static host (Netlify, S3, nginx).
