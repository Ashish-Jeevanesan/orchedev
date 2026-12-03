# orchedev.com

The OrcheDev website. Plain HTML, CSS and JavaScript, with no build step. It follows the same design language as the app (Apple-style materials, type and motion, light and dark).

- `index.html`, `styles.css`, `main.js`: the page. `main.js` reads the latest GitHub release to fill in version numbers and direct download links, and falls back to the Releases page if GitHub can't be reached.
- `assets/`: icon, product screenshots (light and dark) and the social preview image.
- `../netlify.toml`: Netlify settings (base folder `website`, security headers, `/download` and `/github` short links).

## Preview locally

```bash
npx serve website
```

## Deploy

Netlify deploys every push to `main` that changes `website/` or `netlify.toml`. Pull requests get a deploy preview.
