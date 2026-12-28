import { normalizeCommand } from './proposal-commands';

export type ClockAction = 'start' | 'finish' | 'shift';

export interface ClockHour {
  hour: number;
  minute: number;
  /** null = no dijo si era mañana o tarde. */
  meridian: 'am' | 'pm' | null;
}

export interface ParsedClock {
  action: ClockAction;
  /** Cómo nombró al cliente o a quien atiende. Se busca entre las citas reales. */
  who: string | null;
  /** "las de Sergio": habla de varias, no de una. */
  many: boolean;
  /** Con signo: negativo = más temprano. */
  minutes: number | null;
  hour: ClockHour | null;
}

const VERBS: Array<[ClockAction, RegExp]> = [
  [
    'start',
    /^(?:ya\s+)?(?:empieza|empezar|empece|empezo|inicia|iniciar|inicie|inicio|arranca|arrancar|arranque)\b/,
  ],
  [
    'finish',
    /^(?:ya\s+)?(?:termina|terminar|termine|termino|finaliza|finalizar|finalice|finalizo)\b/,
  ],
  [
    'shift',
    /^(?:corre|correr|corra|corramos|atrasa|atrasar|retrasa|retrasar|adelanta|adelantar|aplaza|aplazar)\b/,
  ],
];
const NOUN = /\b(?:citas?|reservas?|turnos?|sesion(?:es)?)\b/;
const EARLIER = /^(?:adelanta|adelantar)\b|\b(?:antes|mas temprano)\b/;

const HOUR =
  /\ba\s+las?\s+(\d{1,2})(?:(?::|\s+y\s+)(\d{1,2}|media|cuarto))?(?:\s*(a\s?m|p\s?m|de la manana|de la tarde|de la noche))?(?![\d:])/;
const MINUTES =
  /\b(?:(\d{1,3})\s*(?:minutos?|mins?|m)|(media hora)|(un cuarto de hora)|(\d|una)\s*horas?)\b/;

/** "15 minutos", "media hora", "una hora". Un número solo también vale al preguntar. */
export function parseMinutes(message: string): number | null {
  const text = normalizeCommand(message);
  const found = MINUTES.exec(text);
  let value: number | null = null;
  if (found) {
    value = found[1]
      ? Number(found[1])
      : found[2]
        ? 30
        : found[3]
          ? 15
          : (found[4] === 'una' ? 1 : Number(found[4])) * 60;
  } else if (/^\d{1,3}$/.test(text)) {
    value = Number(text);
  }
  if (!value) return null;
  return EARLIER.test(text) ? -value : value;
}

export function parseHour(message: string): ClockHour | null {
  const found = HOUR.exec(normalizeCommand(message));
  if (!found) return null;
  const hour = Number(found[1]);
  const minute =
    found[2] === 'media'
      ? 30
      : found[2] === 'cuarto'
        ? 15
        : Number(found[2] ?? 0);
  if (hour > 23 || minute > 59) return null;
  const said = found[3]?.replace(/\s/g, '');
  const meridian = !said
    ? null
    : said === 'am' || said === 'delamanana'
      ? 'am'
      : 'pm';
  return { hour, minute, meridian };
}

const actionOf = (text: string) =>
  VERBS.find(([, verb]) => verb.test(text)) ?? null;

/** ¿Está moviendo la agenda, o preguntando o hablando de otra cosa? */
export function isClockCaptureStart(message: string): boolean {
  if (message.includes('?')) return false;
  const text = normalizeCommand(message);
  const found = actionOf(text);
  if (!found) return false;
  if (NOUN.test(text)) return true;
  // Sin decir "cita": "terminé con Juan", "corre las de Sergio 15 minutos".
  return found[0] === 'shift'
    ? /\b(?:a|las? de|los de)\s+[a-z]/.test(text) && parseMinutes(text) !== null
    : /^(?:ya\s+)?\S+\s+(?:con|la de|el de)\s+[a-z]/.test(text);
}

/** Entiende lo que se pueda de la frase. Lo que falte, Lynko lo pregunta. */
export function parseClockMessage(message: string): ParsedClock {
  const text = normalizeCommand(message);
  const found = actionOf(text);
  const [action, verb] = found ?? (['start', /^$/] as [ClockAction, RegExp]);
  const who = text
    .replace(verb, ' ')
    .replace(HOUR, ' ')
    .replace(MINUTES, ' ')
    .replace(NOUN, ' ')
    .replace(
      /\b(?:mas tarde|mas temprano|antes|despues|hoy|ahora|ya|por favor|que siguen|siguientes?|todas?)\b/g,
      ' ',
    )
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:(?:las?|los?|el|mis?|de|del|con|a|don|dona)\s+)+/, '')
    .replace(/(?:^|\s+)(?:las?|los?|el|mis?|de|del|con|a|por|en|unos)$/, '')
    .slice(0, 64)
    .trim();
  return {
    action,
    who: who || null,
    many:
      /\b(?:citas|reservas|turnos|sesiones|todas)\b/.test(text) ||
      /\blas de\b/.test(text),
    minutes: action === 'shift' ? parseMinutes(text) : null,
    hour: parseHour(text),
  };
}
