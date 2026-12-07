import { IsBoolean, IsInt, IsNotEmpty, IsOptional, IsString, Min } from 'class-validator';

// Anular unidades de UN producto ya enviado a cocina y todavía sin entregar ni
// pagar (p. ej. el cliente canceló la hamburguesa). Sale de la orden y de su
// comanda; no toca los pagos ya registrados de la mesa.
export class CancelOrderItemDto {
  @IsInt()
  @Min(1)
  qty!: number;

  @IsString()
  @IsNotEmpty()
  reason!: string;

  /** true = no se alcanzó a preparar: los insumos vuelven al inventario. */
  @IsOptional()
  @IsBoolean()
  restoreStock?: boolean;

  @IsOptional()
  @IsString()
  byUserName?: string;
}
