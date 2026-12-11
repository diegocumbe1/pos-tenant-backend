import { RequestEnvelope } from 'ask-sdk-model';

/**
 * Respuesta progresiva: Alexa dice algo mientras el backend sigue trabajando.
 *
 * Sin esto, una pregunta que tarda cinco segundos se oye como un Echo colgado.
 * No reemplaza la respuesta ni alarga el plazo de ~8 s que da Amazon: solo
 * llena el silencio.
 *
 * Nunca falla hacia afuera. Si Amazon no la acepta (un simulador sin
 * `apiAccessToken`, un timeout), la respuesta final llega igual.
 */
export async function sendProgressiveResponse(
  envelope: RequestEnvelope,
  speech: string,
  timeoutMs = 1500,
): Promise<boolean> {
  const system = envelope.context?.System;
  const requestId = envelope.request?.requestId;
  if (!system?.apiEndpoint || !system.apiAccessToken || !requestId)
    return false;

  try {
    const response = await fetch(`${system.apiEndpoint}/v1/directives`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${system.apiAccessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        header: { requestId },
        directive: { type: 'VoicePlayer.Speak', speech },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}
