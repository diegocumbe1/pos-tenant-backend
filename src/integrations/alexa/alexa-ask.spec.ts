import { AlexaSkill } from '@prisma/client';
import { SkillRequestSignatureVerifier } from 'ask-sdk-express-adapter';
import { AssistantScopeService } from '../../assistant/assistant-scope.service';
import { AssistantService } from '../../assistant/assistant.service';
import {
  AskRequest,
  AskResult,
  ClaudeAskService,
} from '../../assistant/llm/claude-ask.service';
import { AssistantQuotaException } from '../../assistant/telemetry/assistant-quota.service';
import { AuthenticatedUser } from '../../auth/types/tenant-context.interface';
import { AlexaAuthService } from './alexa-auth.service';
import { AlexaSkillRepository } from './alexa-skill.repository';
import { AlexaService } from './alexa.service';

describe('AlexaService · pregunta libre (ask_lynko)', () => {
  const bella = { id: 't1', name: 'Bella Chic' };
  const actor = { id: 'u1', name: 'Diego' } as AuthenticatedUser;
  const skill = {
    id: 'sk1',
    applicationId: 'test-skill',
  } as unknown as AlexaSkill;
  let claude: {
    enabled: boolean;
    ask: jest.Mock<Promise<AskResult>, [AskRequest]>;
  };
  let assistant: { sales: jest.Mock; assertAssistantAvailable: jest.Mock };
  let scope: { resolveBusiness: jest.Mock };
  let service: AlexaService;

  const send = (question?: string, attributes?: Record<string, unknown>) =>
    service.handleRequest(
      Buffer.from(
        JSON.stringify({
          version: '1.0',
          ...(attributes && { session: { attributes } }),
          context: { System: { application: { applicationId: 'test-skill' } } },
          request: {
            type: 'IntentRequest',
            timestamp: new Date().toISOString(),
            intent: {
              name: 'ask_lynko',
              slots: question
                ? { pregunta: { name: 'pregunta', value: question } }
                : {},
            },
          },
        }),
      ),
      {},
    );

  beforeEach(() => {
    jest
      .spyOn(SkillRequestSignatureVerifier.prototype, 'verify')
      .mockResolvedValue(undefined);
    claude = {
      enabled: true,
      ask: jest.fn<Promise<AskResult>, [AskRequest]>(),
    };
    assistant = {
      sales: jest.fn().mockResolvedValue({ revenueCOP: 840000 }),
      assertAssistantAvailable: jest.fn().mockResolvedValue(undefined),
    };
    scope = {
      resolveBusiness: jest
        .fn()
        .mockResolvedValue({ status: 'resolved', business: bella }),
    };
    service = new AlexaService(
      {
        byApplicationId: jest.fn().mockResolvedValue(skill),
      } as unknown as AlexaSkillRepository,
      {
        actor: jest.fn().mockResolvedValue(actor),
      } as unknown as AlexaAuthService,
      assistant as unknown as AssistantService,
      scope as unknown as AssistantScopeService,
      undefined,
      claude as unknown as ClaudeAskService,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it('las herramientas pasan por la resolución de negocio y queda en sesión', async () => {
    claude.ask.mockImplementation(async ({ runTool }) => {
      const sales = await runTool('ventas', { negocio: '', periodo: 'day' });
      expect(sales).toEqual({ revenueCOP: 840000 });
      return {
        status: 'answered',
        text: 'Hoy llevas 840000 pesos.',
        tools: ['ventas'],
      };
    });

    const result = await send('cómo me fue comparado con ayer');

    expect(scope.resolveBusiness).toHaveBeenCalledWith(
      actor,
      undefined,
      undefined,
      undefined,
    );
    expect(assistant.sales).toHaveBeenCalledWith(actor, bella, 'day');
    expect(result.response.outputSpeech).toMatchObject({
      text: 'Hoy llevas 840000 pesos.',
    });
    expect(result.sessionAttributes).toEqual({ businessId: 't1' });
    expect(result.response.shouldEndSession).toBe(false);
  });

  it('un negocio sin resolver se le devuelve a Claude para que pregunte', async () => {
    scope.resolveBusiness.mockResolvedValue({
      status: 'missing',
      available: [bella, { id: 't2', name: 'DC Tech' }],
    });
    claude.ask.mockImplementation(async ({ runTool }) => {
      await expect(
        runTool('ventas', { negocio: '', periodo: 'day' }),
      ).rejects.toThrow(/¿De cuál negocio\?/);
      return {
        status: 'answered',
        text: '¿De cuál negocio?',
        tools: ['ventas'],
      };
    });
    await send('cómo voy');
    expect(assistant.sales).not.toHaveBeenCalled();
  });

  it('plan sin asistente (Básico): no llama a Claude y lo explica', async () => {
    assistant.assertAssistantAvailable.mockRejectedValue(
      new AssistantQuotaException(
        'plan',
        {
          enabled: false,
          disabledBy: 'plan',
          used: 0,
          limit: 0,
          resetsOn: '2027-01-01',
        },
        'Bella Chic',
      ),
    );
    const result = await send('cuál es la capital de francia');
    expect(claude.ask).not.toHaveBeenCalled();
    expect(assistant.assertAssistantAvailable).toHaveBeenCalledWith(
      actor,
      bella,
    );
    expect(result.response.shouldEndSession).toBe(true);
  });

  it('el superadmin no gasta cupo de ningún negocio', async () => {
    (actor as { isPlatformAdmin?: boolean }).isPlatformAdmin = true;
    claude.ask.mockResolvedValue({
      status: 'answered',
      text: 'París.',
      tools: [],
    });
    try {
      await send('cuál es la capital de francia');
      expect(assistant.assertAssistantAvailable).not.toHaveBeenCalled();
    } finally {
      (actor as { isPlatformAdmin?: boolean }).isPlatformAdmin = false;
    }
  });

  it('apagado: no llama a Claude y ofrece los intents fijos', async () => {
    claude.enabled = false;
    const result = await send('cómo voy', { businessId: 't1' });
    expect(claude.ask).not.toHaveBeenCalled();
    expect(JSON.stringify(result.response.outputSpeech)).toMatch(
      /todavía no están activadas/,
    );
    expect(result.sessionAttributes).toEqual({ businessId: 't1' });
  });

  it('sin pregunta, la pide', async () => {
    const result = await send();
    expect(claude.ask).not.toHaveBeenCalled();
    expect(result.response.outputSpeech).toMatchObject({
      text: '¿Qué quieres saber?',
    });
  });

  it('si se pasa del tiempo, contesta algo útil antes de que Alexa corte', async () => {
    claude.ask.mockResolvedValue({ status: 'timeout', tools: [] });
    const result = await send('algo muy largo');
    expect(JSON.stringify(result.response.outputSpeech)).toMatch(
      /algo más concreto/,
    );
  });
});
