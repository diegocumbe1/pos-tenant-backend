import { OPTIONAL_VARIABLES } from '../template-variables';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  PlatformMessageChannel,
  PlatformMessageStatus,
  PlatformPaymentMethod,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  ChannelAttachment,
  ChannelStatus,
  EMAIL_CHANNEL,
  IPlatformChannelSender,
  WHATSAPP_CHANNEL,
} from '../channels/channel.interface';
import { MessageChannel, SendMessageDto } from '../dto/platform-messaging.dto';
import { MessagingSettingsService } from './messaging-settings.service';
import { PaymentMethodsService } from './payment-methods.service';
import { RecipientResolverService } from './recipient-resolver.service';
import { SubscriptionContextService } from './subscription-context.service';
import { TemplateRendererService } from './template-renderer.service';
import { TemplatesService } from './templates.service';

const CHANNEL_ENUM: Record<MessageChannel, PlatformMessageChannel> = {
  whatsapp: PlatformMessageChannel.WHATSAPP,
  email: PlatformMessageChannel.EMAIL,
};

export interface ChannelPreview {
  channel: MessageChannel;
  to: string | null;
  toName: string | null;
  subject?: string;
  body: string;
  /** Cuerpo HTML del correo. La UI muestra `body`; esto es lo que se envía. */
  html?: string;
  /** Datos que faltan; si trae algo, este canal no se puede enviar. */
  blockers: string[];
  attachments: ChannelAttachment[];
}

export interface SendResult {
  channel: MessageChannel;
  to: string | null;
  status: 'sent' | 'failed' | 'skipped';
  messageId?: string;
  error?: string;
}

/**
 * Arma y despacha los mensajes de plataforma.
 *
 * Es tolerante por canal a propósito: si el correo sale y WhatsApp falla, la
 * respuesta es 200 con el detalle de cada uno. Un 500 dejaría al admin sin saber
 * qué se envió y qué no, que es justo lo que no puede pasar en un cobro.
 */
/**
 * Las plantillas guardadas antes de existir el combo no traen
 * `{{detalle_plan}}`, y el cliente de un combo recibiría solo el total. Si el
 * negocio está en combo y la plantilla no la pide, se pega al final de la
 * línea que muestra `{{valor}}` (o al final del cuerpo). Lo mismo con una
 * cuenta de cobro pendiente. Sin combo ni cobro no toca nada.
 */
export function withComboDetail(body: string, hasCombo: boolean): string {
  if (!hasCombo || body.includes('{{detalle_plan}}')) return body;
  const lines = body.split('\n');
  const index = lines.findIndex((line) => line.includes('{{valor}}'));
  if (index === -1) return `${body}{{detalle_plan}}`;
  lines[index] = `${lines[index]}{{detalle_plan}}`;
  return lines.join('\n');
}

/**
 * "Pago recibido" lleva siempre el abono, el saldo y el enlace del comprobante,
 * aunque la plantilla guardada en la base sea anterior a la variable (o la haya
 * editado el admin). Se pega antes de la firma; si la plantilla ya la usa, o no
 * es la de pago recibido, no toca nada.
 */
export function withReceiptDetail(body: string, templateKey: string): string {
  if (templateKey !== 'payment_received') return body;
  // `valor` es el precio del plan; en esta confirmación hay que decir lo que
  // ENTRÓ (un abono no es el plan completo).
  body = body.replaceAll('{{valor}}', '{{valor_pagado}}');
  if (body.includes('{{detalle_comprobante}}')) return body;
  const lines = body.split('\n');
  const index = lines.findIndex((line) => line.includes('{{firma}}'));
  if (index === -1) return `${body}{{detalle_comprobante}}`;
  // Pegada al renglón anterior a la firma (el vacío entre ambos se conserva).
  let at = index - 1;
  while (at > 0 && lines[at].trim() === '') at -= 1;
  lines[at] = `${lines[at]}{{detalle_comprobante}}`;
  return lines.join('\n');
}

@Injectable()
export class MessageSenderService {
  private readonly logger = new Logger(MessageSenderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly templates: TemplatesService,
    private readonly renderer: TemplateRendererService,
    private readonly subscriptions: SubscriptionContextService,
    private readonly recipients: RecipientResolverService,
    private readonly paymentMethods: PaymentMethodsService,
    private readonly settings: MessagingSettingsService,
    @Inject(WHATSAPP_CHANNEL) private readonly whatsapp: IPlatformChannelSender,
    @Inject(EMAIL_CHANNEL) private readonly email: IPlatformChannelSender,
  ) {}

  /**
   * El recordatorio tiene dos redacciones y la elige el estado de la cuenta, no
   * el admin: si ya venció, corresponde la de mora.
   */
  async resolveTemplateKey(tenantId: string, requestedKey: string) {
    if (requestedKey !== 'payment_reminder') return requestedKey;
    const ctx = await this.subscriptions.build(tenantId);
    return ctx.overdue ? 'payment_overdue' : 'payment_reminder';
  }

  async preview(
    tenantId: string,
    templateKey: string,
    channels: MessageChannel[],
    options: { includeQr?: boolean; bodyOverride?: string } = {},
  ): Promise<{
    templateKey: string;
    perChannel: ChannelPreview[];
    channelStatus: Record<MessageChannel, ChannelStatus>;
  }> {
    const effectiveKey = await this.resolveTemplateKey(tenantId, templateKey);
    // El estado de los canales entra al preview para que un canal caído se vea
    // como bloqueo ANTES de enviar. Antes se descubría al fallar el envío, que
    // dejaba una fila FAILED en el historial por algo que era reconectable.
    const [ctx, recipient, methods, settings, waStatus, emailStatus] =
      await Promise.all([
        this.subscriptions.build(tenantId),
        this.recipients.resolve(tenantId),
        this.paymentMethods.list(false),
        this.settings.get(),
        this.whatsapp.status(),
        this.email.status(),
      ]);
    const channelStatus: Record<MessageChannel, ChannelStatus> = {
      whatsapp: waStatus,
      email: emailStatus,
    };

    const baseValues: Record<string, string> = {
      ...this.subscriptions.toVariables(ctx),
      dueno: recipient.name ?? ctx.tenantName,
      firma: settings.signature ?? 'Equipo Lynko',
      medios_pago: this.paymentMethods.renderText(methods),
      llave_breb: methods.find((m) => m.kind === 'breb')?.reference ?? '',
      link_pago: methods.find((m) => m.kind === 'link')?.reference ?? '',
    };
    const htmlValues = { medios_pago: this.paymentMethods.renderHtml(methods) };

    const attachments = options.includeQr
      ? this.qrAttachments(methods.find((m) => m.isDefault) ?? methods[0])
      : [];

    const perChannel: ChannelPreview[] = [];

    for (const channel of channels) {
      const to = channel === 'whatsapp' ? recipient.whatsapp : recipient.email;
      const blockers: string[] = [...ctx.missing];
      const skipReason =
        channel === 'whatsapp'
          ? recipient.whatsappSkipReason
          : recipient.emailSkipReason;
      if (!to && skipReason) blockers.push(skipReason);

      const status = channelStatus[channel];
      if (!status.ready) {
        blockers.push(
          channel === 'whatsapp'
            ? `El WhatsApp de la plataforma no está conectado (${status.detail ?? status.state ?? 'sin sesión'}). Conéctalo en Mensajería → Canales.`
            : `El correo no está disponible: ${status.detail ?? 'sin configurar'}`,
        );
      }

      const template = await this.templates
        .byKey(effectiveKey, CHANNEL_ENUM[channel])
        .catch((err: Error) => {
          blockers.push(err.message);
          return null;
        });

      if (!template) {
        perChannel.push({
          channel,
          to,
          toName: recipient.name,
          body: '',
          blockers,
          attachments: [],
        });
        continue;
      }

      const subject = template.subject
        ? this.renderer.render(template.subject, baseValues).text
        : undefined;

      // El texto se renderiza siempre desde la plantilla; si el admin editó el
      // cuerpo a mano, ese texto manda y el HTML se deriva de él.
      let body: string;
      let html: string | undefined;

      if (options.bodyOverride) {
        body = options.bodyOverride;
        if (channel === 'email') {
          html = this.renderer.renderHtml(options.bodyOverride, {}).html;
        }
      } else {
        const source = withReceiptDetail(
          // El desglose también hace falta con una cuenta de cobro pendiente:
          // ahí va su descuento (p. ej. ALEX60) y el enlace /cobro/<token>.
          withComboDetail(template.body, !!ctx.combo || !!ctx.pendingCharge),
          effectiveKey,
        );
        const rendered = this.renderer.render(source, baseValues);
        body = rendered.text;
        for (const key of rendered.missing) {
          if (OPTIONAL_VARIABLES.has(key)) continue;
          blockers.push(`falta el dato "${key}"`);
        }
        if (channel === 'email') {
          // Se re-renderiza desde la MISMA plantilla, pero con la versión HTML
          // del bloque de medios de pago (que trae el QR embebido).
          html = this.renderer.renderHtml(source, baseValues, htmlValues).html;
        }
      }

      perChannel.push({
        channel,
        to,
        toName: recipient.name,
        subject,
        body,
        html,
        blockers: [...new Set(blockers)],
        attachments,
      });
    }

    return { templateKey: effectiveKey, perChannel, channelStatus };
  }

  async send(
    tenantId: string,
    dto: SendMessageDto,
    actorUserId: string,
  ): Promise<{ templateKey: string; results: SendResult[] }> {
    const { templateKey, perChannel } = await this.preview(
      tenantId,
      dto.templateKey,
      dto.channels,
      { includeQr: dto.includeQr, bodyOverride: dto.bodyOverride },
    );

    const settings = await this.settings.get();
    const results: SendResult[] = [];

    for (const preview of perChannel) {
      if (preview.blockers.length > 0 || !preview.to) {
        await this.record({
          tenantId,
          templateKey,
          channel: preview.channel,
          status: PlatformMessageStatus.SKIPPED,
          to: preview.to ?? '—',
          toName: preview.toName,
          subject: preview.subject,
          body: preview.body,
          skipReason: preview.blockers.join(' · ') || 'sin destinatario',
          createdBy: actorUserId,
        });
        results.push({
          channel: preview.channel,
          to: preview.to,
          status: 'skipped',
          error: preview.blockers.join(' · ') || 'sin destinatario',
        });
        continue;
      }

      const sender =
        preview.channel === 'whatsapp' ? this.whatsapp : this.email;

      try {
        const sent = await sender.send({
          to: preview.to,
          subject:
            preview.subject ?? `Lynko · ${settings.fromName ?? 'Plataforma'}`,
          body: preview.body,
          html: preview.html,
          attachments: preview.attachments,
        });

        await this.record({
          tenantId,
          templateKey,
          channel: preview.channel,
          status: PlatformMessageStatus.SENT,
          to: preview.to,
          toName: preview.toName,
          subject: preview.subject,
          body: preview.body,
          providerId: sent.id,
          sentAt: new Date(),
          attachments: preview.attachments,
          createdBy: actorUserId,
        });
        results.push({
          channel: preview.channel,
          to: preview.to,
          status: 'sent',
          messageId: sent.id,
        });
      } catch (err) {
        const message = (err as Error).message;
        this.logger.warn(
          `Envío fallido tenant=${tenantId} canal=${preview.channel}: ${message}`,
        );
        await this.record({
          tenantId,
          templateKey,
          channel: preview.channel,
          status: PlatformMessageStatus.FAILED,
          to: preview.to,
          toName: preview.toName,
          subject: preview.subject,
          body: preview.body,
          lastError: message,
          createdBy: actorUserId,
        });
        results.push({
          channel: preview.channel,
          to: preview.to,
          status: 'failed',
          error: message,
        });
      }
    }

    return { templateKey, results };
  }

  history(tenantId?: string, take = 50) {
    return this.prisma.platformMessage.findMany({
      where: tenantId ? { tenantId } : {},
      orderBy: { createdAt: 'desc' },
      take,
    });
  }

  async channelStatus() {
    const [whatsapp, email] = await Promise.all([
      this.whatsapp.status(),
      this.email.status(),
    ]);
    return { whatsapp, email };
  }

  private qrAttachments(method?: PlatformPaymentMethod): ChannelAttachment[] {
    if (!method) return [];
    const out: ChannelAttachment[] = [];
    if (method.qrImageUrl) {
      out.push({
        url: method.qrImageUrl,
        filename: 'qr-pago.webp',
        isImage: true,
      });
    }
    if (method.qrPdfUrl) {
      out.push({ url: method.qrPdfUrl, filename: 'qr-pago.pdf' });
    }
    return out;
  }

  private record(input: {
    tenantId: string;
    templateKey: string;
    channel: MessageChannel;
    status: PlatformMessageStatus;
    to: string;
    toName: string | null;
    subject?: string;
    body: string;
    providerId?: string;
    sentAt?: Date;
    lastError?: string;
    skipReason?: string;
    attachments?: ChannelAttachment[];
    createdBy: string;
  }) {
    return this.prisma.platformMessage.create({
      data: {
        tenantId: input.tenantId,
        templateKey: input.templateKey,
        channel: CHANNEL_ENUM[input.channel],
        status: input.status,
        to: input.to,
        toName: input.toName,
        subject: input.subject,
        body: input.body,
        providerId: input.providerId,
        sentAt: input.sentAt,
        lastError: input.lastError,
        skipReason: input.skipReason,
        attachments: input.attachments?.length
          ? (input.attachments as unknown as object)
          : undefined,
        createdBy: input.createdBy,
      },
    });
  }
}
