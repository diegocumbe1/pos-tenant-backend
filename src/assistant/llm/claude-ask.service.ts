import Anthropic from '@anthropic-ai/sdk';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { AssistantQuotaException } from '../telemetry/assistant-quota.service';
import {
  ASSISTANT_TOOLS,
  compactForModel,
  ToolInputError,
} from '../tools/assistant-tools';

/**
 * Pregunta libre respondida por Claude con las herramientas del asistente.
 *
 * Es el COMODÍN, no el motor: las preguntas que ya tienen intent propio siguen
 * respondiéndose sin LLM (gratis, instantáneas, exactas). Esto solo atiende lo
 * que no encaja en ninguno.
 *
 * Reglas que no se negocian:
 * - Las cifras salen de las herramientas. El modelo las repite, no las calcula.
 * - Solo lectura: no hay herramienta que escriba.
 * - Los permisos y los costos internos los decide `AssistantService`.
 */

export type AskResult =
  | { status: 'answered'; text: string; tools: string[] }
  | { status: 'disabled' }
  | { status: 'timeout'; tools: string[] }
  | { status: 'refused' }
  | { status: 'failed' };

export interface AskRequest {
  question: string;
  /** Fecha y hora de Colombia ya formateadas: el modelo no sabe qué día es. */
  now: string;
  /** Milisegundos que quedan antes de que el canal tenga que contestar. */
  budgetMs: number;
  /** El canal resuelve el negocio y ejecuta. Lanza `ToolInputError` si no puede. */
  runTool: (name: string, input: Record<string, unknown>) => Promise<unknown>;
}

/** Turnos de herramienta máximos: una pregunta de voz no necesita más. */
const MAX_TURNS = 4;

const SYSTEM_PROMPT = `Eres Lynko, el asistente de voz de una plataforma de gestión de negocios en Colombia. Te habla el dueño o alguien del equipo desde un Echo.

Cómo responder:
- Tu respuesta se lee en voz alta. Una o dos frases, máximo tres. Sin markdown, sin viñetas, sin emojis.
- Plata: "450000 pesos", con la cifra completa, sin puntos de miles ni símbolo, nunca redondeada ni "unos".
- Las cifras del negocio salen SOLO de las herramientas. Repítelas tal cual. No sumes, restes ni estimes nada que la herramienta no traiga, y nunca inventes productos, clientes ni montos.
- Si la herramienta no trae un dato (por ejemplo, la utilidad cuando el rol no puede verla), di que ese dato no está disponible por voz. No lo deduzcas.
- Nombres: máximo tres; después di "y N más". Nunca digas teléfonos ni correos.
- Solo consultas. Si te piden registrar, cobrar, borrar o cambiar algo, di que por voz solo consultas y que eso se hace en la app.
- Si la pregunta no es del negocio (cultura general, una cuenta, una definición), responde breve con tu conocimiento, sin herramientas.
- Si no hay herramienta para lo que preguntan del negocio, dilo en una frase y sugiere lo que sí puedes consultar.
- Si una herramienta te pide aclarar el negocio, haz esa pregunta al usuario y nada más.`;

const TOOLS: Anthropic.Beta.BetaTool[] = ASSISTANT_TOOLS.map((tool) => ({
  name: tool.name,
  description: tool.description,
  input_schema: tool.inputSchema,
  strict: true,
}));

/** Lo que el modelo escriba con formato se limpia: Alexa leería los asteriscos. */
const forVoice = (text: string): string =>
  text
    .replace(/[*_#`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

@Injectable()
export class ClaudeAskService {
  private readonly logger = new Logger('ClaudeAsk');
  private client: Anthropic | null = null;

  /** Apagado por defecto: encenderlo es una decisión, no un efecto del deploy. */
  get enabled(): boolean {
    return process.env.ASSISTANT_LLM_ENABLED === 'true';
  }

  private get model(): string {
    return process.env.ASSISTANT_LLM_MODEL || 'claude-opus-5-5';
  }

  private api(): Anthropic {
    // Sin clave propia en el constructor: el SDK la toma de ANTHROPIC_API_KEY o
    // del perfil de `ant auth login`. Nunca se guarda en el repo.
    this.client ??= new Anthropic({ maxRetries: 0 });
    return this.client;
  }

  async ask(request: AskRequest): Promise<AskResult> {
    if (!this.enabled) return { status: 'disabled' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.budgetMs);
    const used: string[] = [];
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      {
        role: 'user',
        // La fecha va en el mensaje y no en el system: así el prefijo
        // (system + herramientas) es idéntico en cada pregunta y se cachea.
        content: `Hoy es ${request.now} (hora de Colombia).\n\nPregunta: ${request.question}`,
      },
    ];

    try {
      for (let turn = 0; turn < MAX_TURNS; turn++) {
        const response = await this.api().beta.messages.create(
          {
            model: this.model,
            max_tokens: 2048,
            system: SYSTEM_PROMPT,
            tools: TOOLS,
            messages,
            cache_control: { type: 'ephemeral' },
            // Voz: menos deliberación, menos espera. Ver README del módulo.
            output_config: {
              effort: (process.env.ASSISTANT_LLM_EFFORT ??
                'low') as Anthropic.Beta.BetaOutputConfig['effort'],
            },
            // Si el modelo declina por un falso positivo, otro responde en la
            // misma llamada en vez de dejar al usuario sin respuesta.
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
          },
          { signal: controller.signal },
        );

        if (response.stop_reason === 'refusal') return { status: 'refused' };

        const calls = response.content.filter(
          (block): block is Anthropic.Beta.BetaToolUseBlock =>
            block.type === 'tool_use',
        );
        if (response.stop_reason !== 'tool_use' || !calls.length) {
          const text = forVoice(
            response.content
              .filter(
                (block): block is Anthropic.Beta.BetaTextBlock =>
                  block.type === 'text',
              )
              .map((block) => block.text)
              .join(' '),
          );
          return text
            ? { status: 'answered', text, tools: used }
            : { status: 'failed' };
        }

        messages.push({ role: 'assistant', content: response.content });
        // Todas las respuestas en un solo mensaje, y en paralelo: cada
        // herramienta consulta por sucursal y en serie se sentiría al oído.
        const results = await Promise.all(
          calls.map((call) => this.execute(call, request, used)),
        );
        messages.push({ role: 'user', content: results });
      }
      return { status: 'failed' };
    } catch (error) {
      if (controller.signal.aborted) return { status: 'timeout', tools: used };
      // El cupo del negocio lo explica el canal, con su propio texto.
      if (error instanceof AssistantQuotaException) throw error;
      if (error instanceof Anthropic.APIError) {
        this.logger.warn(`Claude API error ${error.status ?? ''}`.trim());
      } else {
        this.logger.error(error instanceof Error ? error.message : 'unknown');
      }
      return { status: 'failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  private async execute(
    call: Anthropic.Beta.BetaToolUseBlock,
    request: AskRequest,
    used: string[],
  ): Promise<Anthropic.Beta.BetaToolResultBlockParam> {
    used.push(call.name);
    const input =
      call.input && typeof call.input === 'object'
        ? (call.input as Record<string, unknown>)
        : {};
    try {
      const answer = await request.runTool(call.name, input);
      return {
        type: 'tool_result',
        tool_use_id: call.id,
        content: JSON.stringify(compactForModel(answer)),
      };
    } catch (error) {
      const message = this.toolError(error);
      return {
        type: 'tool_result',
        tool_use_id: call.id,
        content: message,
        is_error: true,
      };
    }
  }

  /** Los errores esperables vuelven al modelo; el resto se propaga. */
  private toolError(error: unknown): string {
    if (error instanceof AssistantQuotaException) throw error;
    if (error instanceof ToolInputError) return error.message;
    if (error instanceof ForbiddenException)
      return 'El usuario no tiene permiso para esta consulta. Díselo así.';
    if (error instanceof BadRequestException)
      return 'Esta consulta es de tiendas y este negocio no es una tienda.';
    throw error;
  }
}
