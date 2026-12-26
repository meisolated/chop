export const loginPage = (message = "") => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>Sign in to Chop</title>
<link rel="icon" href="/icon.png">
<style>
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center;
    font: 16px/1.5 system-ui; background: light-dark(#ececef, #1b1b1c) }
  form { width: min(320px, calc(100vw - 48px)); display: grid; gap: 14px }
  h1 { font-size: 22px; margin: 0 0 4px }
  label { display: grid; gap: 6px; font-size: 14px }
  input, button { font: inherit; padding: 11px 13px; border-radius: 10px;
    border: 1px solid light-dark(#c9c9d0, #48484c) }
  input { background: light-dark(white, #262628); color: inherit }
  button { background: light-dark(#1c1c1f, #f2f2f4); color: light-dark(white, #111);
    border: 0; font-weight: 600 }
  p { margin: 0; color: light-dark(#b3261e, #ffb4ab); font-size: 14px }
</style>
<form method="post" action="/login">
  <h1>Chop</h1>
  <label>Password<input name="password" type="password" autocomplete="current-password" required autofocus></label>
  ${message && `<p role="alert">${message}</p>`}
  <button>Sign in</button>
</form>
</html>`
