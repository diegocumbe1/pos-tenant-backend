import Anthropic from '@anthropic-ai/sdk';
import { ForbiddenException } from '@nestjs/common';
import { AssistantQuotaException } from '../telemetry/assistant-quota.service';
import { ClaudeAskService } from './claude-ask.service';

type Create = jest.Mock<Promise<unknown>, [Record<string, unknown>, unknown?]>;

const toolUse = (name: string, input: Record<string, unknown>) => ({
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: `id-${name}`, name, input }],
});
const reply = (text: string) => ({
  stop_reason: 'end_turn',
  content: [{ type: 'text', text }],
});

describe('ClaudeAskService', () => {
  let service: ClaudeAskService;
  let create: Create;
  const env = { ...process.env };

  beforeEach(() => {
    process.env.ASSISTANT_LLM_ENABLED = 'true';
    service = new ClaudeAskService();
    create = jest.fn() as Create;
    // El cliente real nunca se construye en las pruebas: nada sale a la red.
    (service as unknown as { client: unknown }).client = {
      beta: { messages: { create } },
    };
  });
  afterEach(() => {
    process.env = { ...env };
  });

  const ask = (runTool = jest.fn()) =>
    service.ask({
      question: '¿cuánto vendí hoy?',
      now: 'jueves, 10 de diciembre de 2026, 9:00 a. m.',
      budgetMs: 5000,
      runTool,
    });

  it('apagado por defecto: no llama a la API', async () => {
    delete process.env.ASSISTANT_LLM_ENABLED;
    expect(await ask()).toEqual({ status: 'disabled' });
    expect(create).not.toHaveBeenCalled();
  });

  it('ejecuta la herramienta y devuelve la frase limpia para voz', async () => {
    create
      .mockResolvedValueOnce(toolUse('ventas', { negocio: '', periodo: 'day' }))
      .mockResolvedValueOnce(reply('Hoy llevas **840000 pesos** en 6 ventas.'));
    const runTool = jest.fn().mockResolvedValue({ revenueCOP: 840000 });

    const result = await ask(runTool);

    expect(result).toEqual({
      status: 'answered',
      text: 'Hoy llevas 840000 pesos en 6 ventas.',
      tools: ['ventas'],
    });
    expect(runTool).toHaveBeenCalledWith('ventas', {
      negocio: '',
      periodo: 'day',
    });
    const second = create.mock.calls[1][0] as {
      messages: { role: string; content: unknown }[];
    };
    expect(second.messages.at(-1)).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'id-ventas',
          content: JSON.stringify({ revenueCOP: 840000 }),
        },
      ],
    });
    // El prefijo cacheable no cambia entre preguntas: la fecha va en el mensaje.
    expect(String(create.mock.calls[0][0].system)).not.toMatch(/2026/);
  });

  it('un permiso faltante vuelve al modelo como error, no tumba la respuesta', async () => {
    create
      .mockResolvedValueOnce(
        toolUse('gastos', { negocio: '', periodo: 'month' }),
      )
      .mockResolvedValueOnce(reply('Tu usuario no puede ver los gastos.'));
    const result = await ask(
      jest.fn().mockRejectedValue(new ForbiddenException()),
    );

    expect(result.status).toBe('answered');
    const toolResult = (
      create.mock.calls[1][0] as {
        messages: { content: { is_error?: boolean }[] }[];
      }
    ).messages.at(-1)!.content[0];
    expect(toolResult.is_error).toBe(true);
  });

  it('el cupo agotado se propaga para que el canal lo explique', async () => {
    create.mockResolvedValueOnce(
      toolUse('ventas', { negocio: '', periodo: 'day' }),
    );
    const quota = Object.create(AssistantQuotaException.prototype) as Error;
    await expect(ask(jest.fn().mockRejectedValue(quota))).rejects.toBe(quota);
  });

  it('se rinde a tiempo si la API no contesta', async () => {
    create.mockImplementation(
      (_body, options) =>
        new Promise((_, reject) =>
          (options as { signal: AbortSignal }).signal.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
          ),
        ),
    );
    const result = await service.ask({
      question: 'x',
      now: 'hoy',
      budgetMs: 20,
      runTool: jest.fn(),
    });
    expect(result).toEqual({ status: 'timeout', tools: [] });
  });

  it('una negativa del modelo no se lee como respuesta', async () => {
    create.mockResolvedValueOnce({ stop_reason: 'refusal', content: [] });
    expect(await ask()).toEqual({ status: 'refused' });
  });

  it('un error de la API no se filtra al usuario', async () => {
    create.mockRejectedValueOnce(
      new Anthropic.APIError(500, undefined, 'boom', new Headers()),
    );
    expect(await ask()).toEqual({ status: 'failed' });
  });
});
