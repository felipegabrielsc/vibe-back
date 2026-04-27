// models/Event.ts
import { Schema, model, Document, Types } from 'mongoose';
import { IUser } from './User';

// 🔥 Interface para a estrutura de cada Lote
export interface ILote {
    nome: string;
    valorInteira: number;
    valorMeia: number;
    quantidadeInteira: number;
    quantidadeMeia: number;
}

export interface IEvent extends Document {
    nome: string;
    imagem: string;
    imagemDescricao?: string;
    categoria: string;
    descricao: string;
    cep: string;
    rua: string;
    bairro: string;
    numero: string;
    complemento?: string;
    cidade: string;
    estado: string;
    linkMaps: string;
    dataInicio: string;
    horaInicio: string;
    horaTermino: string;
    dataFimVendas?: string;
    dataInicioVendas?: string;
    
    // 🔥 Agora usamos um Array de Lotes em vez de valores fixos
    lotes: ILote[]; 
    
    temMeia?: boolean;
    criadoPor: Types.ObjectId | IUser;
    status: "em_analise" | "aprovado" | "rejeitado" | "em_reanalise" | "finalizado";
}

const EventSchema = new Schema<IEvent>({
    nome: { type: String, required: true },
    imagem: { type: String, required: true },
    imagemDescricao: { type: String },
    categoria: { type: String, required: true },
    descricao: { type: String, required: true },
    cep: { type: String, required: true },
    rua: { type: String, required: true },
    bairro: { type: String, required: true },
    numero: { type: String, required: true },
    complemento: { type: String },
    cidade: { type: String, required: true },
    estado: { type: String, required: true },
    linkMaps: { type: String, required: true },
    dataInicio: { type: String, required: true },
    horaInicio: { type: String, required: true },
    horaTermino: { type: String, required: true },
    dataFimVendas: { type: String },
    dataInicioVendas: { type: String },

    // 🔥 Configuração do Array de Lotes no Schema
    lotes: [{
        nome: { type: String, required: true },
        valorInteira: { type: Number, required: true },
        valorMeia: { type: Number, default: 0 },
        quantidadeInteira: { type: Number, required: true },
        quantidadeMeia: { type: Number, default: 0 }
    }],

    temMeia: { type: Boolean, default: false },
    criadoPor: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: {
        type: String,
        enum: ["em_analise", "aprovado", "rejeitado", "em_reanalise", "finalizado"],
        default: "em_analise"
    }
}, { timestamps: true });

export default model<IEvent>('Event', EventSchema);