export interface InvoiceStatus {
  clave: string
  consecutivo: string
  ambiente: 'sandbox' | 'production'
  estado: 'por_confirmar' | 'recibido' | 'procesando' | 'aceptado' | 'rechazado' | 'error'
  total: number
}

export interface InvoicePreview {
  issuer: string
  environment: InvoiceStatus['ambiente']
  total: number
}
