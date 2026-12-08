// O céu no alto da lista de vaults (docs/brand.md): uma constelação parada que some para baixo e,
// no canto direito, um arco de carta celeste, que é o anel do símbolo em grande, com os pinos e as
// nervuras saindo do centro. É decoração: não tem animação, não recebe o mouse e fica fora da árvore
// de acessibilidade. O desenho sai de uma semente fixa, então é o mesmo em toda visita.

const W = 2560
const H = 320
const LINK = 58

interface Star { x: number; y: number; r: number; o: number; gold: boolean }

function rng(seed: number) {
  let s = seed
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296
}

const n1 = (v: number) => Math.round(v * 10) / 10
const n2 = (v: number) => Math.round(v * 100) / 100

function build() {
  const r = rng(20)
  const stars: Star[] = []
  // Mais estrelas no alto: é lá que o céu aparece inteiro.
  for (let i = 0; i < Math.round((W * H) / 3000); i++) {
    stars.push({ x: n1(r() * W), y: n1(Math.pow(r(), 1.7) * H), r: n2(0.5 + r() * 1.5), o: n2(0.35 + r() * 0.65), gold: r() < 1 / 6 })
  }
  const links: { a: Star; b: Star; o: number }[] = []
  for (let i = 0; i < stars.length; i++) {
    for (let j = i + 1; j < stars.length; j++) {
      const d = Math.hypot(stars[i].x - stars[j].x, stars[i].y - stars[j].y)
      if (d < LINK) links.push({ a: stars[i], b: stars[j], o: n2(0.5 * (1 - d / LINK)) })
    }
  }
  // O arco: o centro fica fora da tela, acima e à direita.
  const cx = W - 150
  const cy = -70
  const R = 330
  const ribs: { x: number; y: number; big: boolean; gold: boolean }[] = []
  for (let k = 0; k < 16; k++) {
    const t = (Math.PI * 2 * k) / 16 + Math.PI / 16
    const y = cy + Math.sin(t) * R
    if (y < -4) continue
    ribs.push({ x: n1(cx + Math.cos(t) * R), y: n1(y), big: k % 2 === 0, gold: k % 4 === 1 })
  }
  return { stars, links, chart: { cx, cy, R, inner: 250, ribs } }
}

const SKY = build()

export function CelestialSky() {
  const { stars, links, chart } = SKY
  return (
    <div className="vault-sky" aria-hidden="true">
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} focusable="false">
        <g className="vault-sky-links" strokeWidth={0.7}>
          {links.map(({ a, b, o }, i) => <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} strokeOpacity={o} />)}
        </g>
        {stars.map((s, i) => (
          <circle key={i} className={s.gold ? 'vault-sky-gold' : 'vault-sky-star'} cx={s.x} cy={s.y} r={s.r} fillOpacity={s.o} />
        ))}
        <g className="vault-sky-chart" fill="none" strokeWidth={1.1} strokeOpacity={0.75}>
          <circle cx={chart.cx} cy={chart.cy} r={chart.R} />
          <circle cx={chart.cx} cy={chart.cy} r={chart.inner} strokeDasharray="2 7" />
          {chart.ribs.map((p, i) => <line key={i} x1={chart.cx} y1={chart.cy} x2={p.x} y2={p.y} />)}
        </g>
        {chart.ribs.map((p, i) => (
          <circle key={i} className={p.gold ? 'vault-sky-gold' : 'vault-sky-star'} cx={p.x} cy={p.y} r={p.big ? 4 : 2.6} fillOpacity={0.85} />
        ))}
      </svg>
    </div>
  )
}
