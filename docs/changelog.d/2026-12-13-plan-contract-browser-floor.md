## 2026-12-13 - Point planning checks to the browser floor

The browser proof now uses the support floor in `vite.config.ts`. Review found that the phrase "oldest supported browser" alone could lead an agent to test a later browser version and miss a problem on an older field iPad.
