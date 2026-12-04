create table public.facturas_electronicas (
  pedido_id bigint primary key references public.pedidos(id),
  clave text not null unique check (clave ~ '^506[0-9]{6}[A-Z0-9]{12}[0-9]{29}$'),
  emisor text not null,
  consecutivo text not null check (consecutivo ~ '^[0-9]{20}$'),
  ambiente text not null check (ambiente in ('sandbox', 'production')),
  estado text not null check (estado in ('por_confirmar', 'recibido', 'procesando', 'aceptado', 'rechazado', 'error')),
  total numeric(18,5) not null check (total > 0),
  solicitud jsonb not null,
  respuesta_xml text,
  creado_en timestamptz not null default now(),
  unique (ambiente, emisor, consecutivo)
);

alter table public.facturas_electronicas enable row level security;
revoke all on public.facturas_electronicas from public, anon, authenticated;
grant select, insert, update on public.facturas_electronicas to service_role;

create table private.consecutivos_factura (
  serie text primary key,
  ultimo bigint not null check (ultimo between 1 and 9999999999)
);

alter table private.consecutivos_factura enable row level security;
revoke all on private.consecutivos_factura from public, anon, authenticated;
grant usage on schema private to service_role;
grant select, insert, update on private.consecutivos_factura to service_role;

create function public.reservar_consecutivo_factura(p_serie text, p_ultimo_anterior bigint)
returns bigint
language sql
security invoker
set search_path = ''
as $$
  insert into private.consecutivos_factura as serie (serie, ultimo)
  values (p_serie, p_ultimo_anterior + 1)
  on conflict (serie) do update set ultimo = serie.ultimo + 1
  returning ultimo;
$$;

revoke all on function public.reservar_consecutivo_factura(text, bigint) from public, anon, authenticated;
grant execute on function public.reservar_consecutivo_factura(text, bigint) to service_role;
