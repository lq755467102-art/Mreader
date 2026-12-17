import mermaid from 'mermaid';

let initializedTheme = null;
let renderCounter = 0;

export async function renderMermaidBlocks(container, isDark, stillCurrent = () => true) {
  if (!container || !stillCurrent()) return;
  const blocks = container.querySelectorAll('.mr-mermaid');
  if (blocks.length === 0) return;

  const targetTheme = isDark ? 'neutral-dark' : 'default';
  if (initializedTheme !== targetTheme) {
    mermaid.initialize(
      isDark
        ? {
            startOnLoad: false,
            securityLevel: 'strict',
            theme: 'base',
            fontFamily: 'inherit',
            themeVariables: {
              darkMode: true,
              background: '#141414',
              primaryColor: '#1f1f1f',
              primaryTextColor: '#ececec',
              primaryBorderColor: '#484848',
              lineColor: '#999999',
              secondaryColor: '#1a1a1a',
              tertiaryColor: '#141414',
              mainBkg: '#1f1f1f',
              nodeBorder: '#484848',
              clusterBkg: '#161616',
              clusterBorder: '#3a3a3a',
              titleColor: '#ececec',
              edgeLabelBackground: '#141414',
            },
          }
        : {
            startOnLoad: false,
            securityLevel: 'strict',
            theme: 'default',
            fontFamily: 'inherit',
          }
    );
    initializedTheme = targetTheme;
  }

  for (const el of blocks) {
    const rawAttr = el.getAttribute('data-mermaid-source') || '';
    let source = '';
    if (rawAttr) {
      try {
        source = decodeURIComponent(rawAttr);
      } catch {
        source = rawAttr;
      }
    } else {
      source = el.querySelector('code')?.textContent || '';
    }
    if (!source.trim()) continue;
    if (!stillCurrent() || !el.isConnected) return;
    try {
      renderCounter += 1;
      const id = `mreader-mermaid-${renderCounter}`;
      const { svg } = await mermaid.render(id, source);
      if (!stillCurrent() || !el.isConnected) return;
      el.innerHTML = svg;
    } catch (err) {
      if (!stillCurrent() || !el.isConnected) return;
      el.innerHTML = `<div class="mr-mermaid-error">Mermaid 图表语法解析失败：${String(err?.message || err)}<pre><code>${source
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')}</code></pre></div>`;
    }
  }
}
