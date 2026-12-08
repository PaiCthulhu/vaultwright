// O símbolo da marca (docs/brand.md): um anel com oito pinos, a estrela de nervuras, quatro pedras e
// o centro dourado. As cores vêm de --mark-rib, --mark-rib-hi e --mark-boss (app/globals.css), que
// mudam com o tema; a classe `brand-night` as fixa nas do tema escuro, para o símbolo sobre a noite
// do login. Os mesmos desenhos, com as cores fixas, estão em public/brand/ para uso fora do app.

interface BrandMarkProps {
  /** Lado, em px. */
  size?: number
  /**
   * `full` é o desenho completo, a partir de 32px. `small` é o reduzido (anel, estrela cheia e o
   * centro), para tamanhos menores: nele as nervuras de 1,6 num viewBox de 48 virariam mancha.
   */
  variant?: 'full' | 'small'
  className?: string
  /** Nome acessível. Sem ele o símbolo é decorativo: quem o usa já escreve o nome ao lado. */
  label?: string
}

const PINS: ReadonlyArray<readonly [number, number]> = [
  [42.94, 31.85], [42.94, 16.15], [5.06, 31.85], [5.06, 16.15],
  [31.85, 42.94], [16.15, 42.94], [31.85, 5.06], [16.15, 5.06],
]
const STONES: ReadonlyArray<readonly [number, number]> = [[24, 15], [33, 24], [24, 33], [15, 24]]

export function BrandMark({ size = 32, variant = 'full', className, label }: BrandMarkProps) {
  const a11y = label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true }
  return (
    <svg viewBox="0 0 48 48" width={size} height={size} className={className} style={{ flex: 'none' }} {...a11y}>
      {variant === 'full' ? (
        <>
          <g fill="none" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round">
            <g stroke="var(--mark-rib)">
              <circle cx={24} cy={24} r={20.5} />
              <path d="M9.5 9.5 38.5 38.5M38.5 9.5 9.5 38.5M24 15V33M15 24H33" />
            </g>
            <path stroke="var(--mark-rib-hi)" d="M9.5 9.5 24 15 38.5 9.5 33 24 38.5 38.5 24 33 9.5 38.5 15 24Z" />
          </g>
          <g fill="var(--mark-rib-hi)">
            {PINS.map(([x, y]) => <circle key={`p${x}-${y}`} cx={x} cy={y} r={1.5} />)}
            {STONES.map(([x, y]) => <circle key={`s${x}-${y}`} cx={x} cy={y} r={1.9} />)}
          </g>
          <circle cx={24} cy={24} r={4.8} fill="var(--mark-boss)" />
        </>
      ) : (
        <>
          <circle cx={24} cy={24} r={19.4} fill="none" stroke="var(--mark-rib-hi)" strokeWidth={3.2} />
          <path fill="var(--mark-rib-hi)" d="M11.4 11.4 24 18.4 36.6 11.4 29.6 24 36.6 36.6 24 29.6 11.4 36.6 18.4 24Z" />
          {/* O vão entre o centro e a estrela é um traço na cor do fundo onde o símbolo está. */}
          <circle cx={24} cy={24} r={5.8} fill="var(--mark-boss)" stroke="var(--mark-gap, var(--bg-secondary))" strokeWidth={1.6} />
        </>
      )}
    </svg>
  )
}
