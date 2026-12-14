/** Tela de autorização: o dono confirma com a senha antes do Claude receber o token. */

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function renderLoginPage(p: {
  action: string;
  pendingId: string;
  clientName: string;
  redirectHost: string;
  scopeDescription: string;
  error?: string;
}): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Autorizar acesso ao WhatsApp</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.45; }
  h1 { font-size: 1.3rem; margin-bottom: .5rem; }
  .box { border: 1px solid #8884; border-radius: .75rem; padding: 1.25rem; }
  .host { font-weight: 600; word-break: break-all; }
  .erro { color: #c62828; font-weight: 600; }
  label { display: block; margin: 1rem 0 .35rem; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: .6rem; font-size: 1rem; border-radius: .5rem; border: 1px solid #8888; }
  .acoes { display: flex; gap: .5rem; margin-top: 1rem; }
  button { flex: 1; padding: .65rem; font-size: 1rem; border-radius: .5rem; border: 1px solid #8888; cursor: pointer; }
  button.ok { background: #1b873f; color: #fff; border-color: #1b873f; }
  small { color: #888; }
</style>
</head>
<body>
<div class="box">
  <h1>Autorizar acesso ao WhatsApp</h1>
  <p><strong>${esc(p.clientName)}</strong> quer ler e enviar mensagens pelo seu WhatsApp (${esc(p.scopeDescription)}).</p>
  <p>Depois de autorizar, você volta para <span class="host">${esc(p.redirectHost)}</span>. Se não reconhece esse endereço, recuse.</p>
  ${p.error ? `<p class="erro">${esc(p.error)}</p>` : ''}
  <form method="post" action="${esc(p.action)}">
    <input type="hidden" name="pedido" value="${esc(p.pendingId)}">
    <label for="senha">Senha do dono deste servidor</label>
    <input id="senha" name="senha" type="password" autocomplete="current-password" autofocus>
    <div class="acoes">
      <button type="submit" name="acao" value="autorizar" class="ok">Autorizar</button>
      <button type="submit" name="acao" value="recusar">Recusar</button>
    </div>
  </form>
  <p><small>Este pedido vale por 10 minutos.</small></p>
</div>
</body>
</html>`;
}
