// Textos das respostas 400 da API de propriedades que o cliente reconhece. Ficam num módulo
// sem Node para a rota e o navegador usarem exatamente a mesma string. Aqui também fica o erro
// com status (`PropertyError`), comum à edição de valor e à gravação do `.vaultwright`.
export const TYPE_CHANGE_ERROR = 'O valor mudaria o tipo da propriedade'
export const IMAGE_VALUE_ERROR = 'O valor não pode citar imagem do vault'

// Configuração de propriedades do vault que não pôde ser lida (503).
export const CONFIG_UNREADABLE = 'A configuração de propriedades do vault não pôde ser lida'

// Cor personalizada de uma opção com hex que não é `#rrggbb` ou opacidade fora de 0 a 100 (400).
export const CUSTOM_COLOR_INVALID = 'Cor personalizada inválida'

// A rede de segurança de uma gravação que não leria de volta o que escreveu (422).
export const WRITE_NOT_VERIFIED = 'A gravação foi cancelada: o resultado não conferiu'

// Erro com o status HTTP que a rota devolve. `extra` vai junto no corpo da resposta; `options.cause`
// é o erro de origem (o de leitura ou o de gravação), só para quem chama no servidor.
export class PropertyError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}
