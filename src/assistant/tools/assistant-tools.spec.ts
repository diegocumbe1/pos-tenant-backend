import { AuthenticatedUser } from '../../auth/types/tenant-context.interface';
import { AssistantService } from '../assistant.service';
import {
  ASSISTANT_TOOLS,
  compactForModel,
  runAssistantTool,
  toPeriod,
  ToolInputError,
} from './assistant-tools';

const actor = { id: 'u1' } as AuthenticatedUser;
const business = { id: 't1', name: 'Bella Chic' };

describe('herramientas del asistente', () => {
  it('cada herramienta del catálogo se puede ejecutar', async () => {
    const assistant = new Proxy(
      {},
      { get: () => jest.fn().mockResolvedValue({ ok: true }) },
    ) as unknown as AssistantService;
    for (const tool of ASSISTANT_TOOLS) {
      await expect(
        runAssistantTool(assistant, actor, business, tool.name, {
          negocio: '',
          periodo: 'day',
          nombre: 'labial',
        }),
      ).resolves.toEqual({ ok: true });
    }
  });

  it('los esquemas son estrictos: todo campo declarado es obligatorio', () => {
    for (const tool of ASSISTANT_TOOLS) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect([...tool.inputSchema.required].sort()).toEqual(
        Object.keys(tool.inputSchema.properties).sort(),
      );
    }
  });

  it.each([
    ['day', 'day'],
    ['lastMonth', 'lastMonth'],
    ['last:15', 'last:15'],
    ['month:2026-03', 'month:2026-03'],
    ['last:0', null],
    ['month:2026-13', null],
    ['ayer', null],
    [7, null],
  ])('período %p → %p', (value, expected) => {
    expect(toPeriod(value)).toBe(expected);
  });

  it('un período inválido vuelve al modelo como error, sin consultar', async () => {
    const sales = jest.fn();
    await expect(
      runAssistantTool(
        { sales } as unknown as AssistantService,
        actor,
        business,
        'ventas',
        { negocio: '', periodo: 'el otro mes' },
      ),
    ).rejects.toBeInstanceOf(ToolInputError);
    expect(sales).not.toHaveBeenCalled();
  });

  it('recorta listas sin tocar cifras y quita contactos', () => {
    const customers = Array.from({ length: 12 }, (_, i) => ({
      name: `C${i}`,
      amountCOP: 1000 + i,
      phone: '3001234567',
      email: 'a@b.co',
    }));
    const result = compactForModel({ totalCOP: 123457, customers }) as {
      totalCOP: number;
      customers: { primeros: Record<string, unknown>[]; total: number };
    };
    expect(result.totalCOP).toBe(123457);
    expect(result.customers.total).toBe(12);
    expect(result.customers.primeros).toHaveLength(10);
    expect(result.customers.primeros[0]).toEqual({
      name: 'C0',
      amountCOP: 1000,
    });
  });
});
