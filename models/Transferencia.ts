// models/Transferencia.ts
import { Schema, model, Model, Document, Types, models } from 'mongoose';

export type TipoTransferencia = 'Direta' | 'Segura';
export type PagadorTaxa = 'Remetente' | 'Destinatario';
export type StatusTransferencia = 'Pendente' | 'Concluida' | 'Cancelada' | 'Expirada';

export interface ITransferencia extends Document {
    ingressoId: Types.ObjectId;
    remetenteId: Types.ObjectId;
    destinatarioEmail: string; // O e-mail de quem vai receber
    tipo: TipoTransferencia;
    quemPagaTaxa: PagadorTaxa;
    valorOriginal: number; // Valor base do ingresso
    valorRevenda?: number; // Preço cobrado na Transferência Segura
    valorTaxa: number; // O valor calculado dos 7% ou 10%
    status: StatusTransferencia;
    paymentId?: string; // ID do Mercado Pago gerado para pagar a taxa/revenda
    preferenceUrl?: string;
    expiresAt: Date; // Tempo limite para o destinatário aceitar/pagar (Ex: 24h)
    createdAt: Date;
    updatedAt: Date;
}

const transferenciaSchema = new Schema<ITransferencia>({
    ingressoId: { type: Schema.Types.ObjectId, ref: 'Ingresso', required: true },
    remetenteId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    destinatarioEmail: { type: String, required: true, lowercase: true },
    tipo: { type: String, enum: ['Direta', 'Segura'], required: true },
    quemPagaTaxa: { type: String, enum: ['Remetente', 'Destinatario'], required: true },
    valorOriginal: { type: Number, required: true },
    valorRevenda: { type: Number },
    valorTaxa: { type: Number, required: true },
    status: { 
        type: String, 
        enum: ['Pendente', 'Concluida', 'Cancelada', 'Expirada'], 
        default: 'Pendente' 
    },
    paymentId: { type: String },
    preferenceUrl: { type: String },
    expiresAt: { type: Date, required: true }
}, { timestamps: true });

// Cria um índice para expirar automaticamente ou buscar rápido
transferenciaSchema.index({ status: 1, destinatarioEmail: 1 });

const Transferencia = (models.Transferencia as Model<ITransferencia>) || model<ITransferencia>('Transferencia', transferenciaSchema);

export default Transferencia;