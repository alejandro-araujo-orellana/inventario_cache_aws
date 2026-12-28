-- Schema for the inventario_api database (PostgreSQL 15).
-- Derived from the original pg_dump; contains structure and the two roles only, no real data.
-- Docker Compose runs it automatically on the first start of an empty volume.
-- The first admin user is created with: cd inventario-api && npm run crear-admin

CREATE TABLE public.roles (
    id          serial PRIMARY KEY,
    nombre      character varying(50) NOT NULL UNIQUE,
    descripcion text
);

CREATE TABLE public.usuarios (
    id            serial PRIMARY KEY,
    email         character varying(255) NOT NULL UNIQUE,
    password_hash character varying(255) NOT NULL,
    rol_id        integer NOT NULL REFERENCES public.roles(id) ON DELETE RESTRICT,
    activo        boolean DEFAULT true,
    creado_en     timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE public.productos (
    id             serial PRIMARY KEY,
    sku            character varying(50) NOT NULL UNIQUE,
    nombre         character varying(150) NOT NULL,
    descripcion    text,
    precio         numeric(10,2) NOT NULL,
    stock          integer DEFAULT 0 NOT NULL,
    creadon_en     timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    actualizado_en timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);

-- append-only audit trail: one row per stock movement
CREATE TABLE public.historial_inventario (
    id               serial PRIMARY KEY,
    producto_id      integer NOT NULL REFERENCES public.productos(id) ON DELETE CASCADE,
    usuario_id       integer NOT NULL REFERENCES public.usuarios(id) ON DELETE RESTRICT,
    tipo_movimiento  character varying(20) NOT NULL,
    cantidad         integer NOT NULL,
    stock_resultante integer NOT NULL,
    motivo           text,
    fecha            timestamp without time zone DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_historial_producto ON public.historial_inventario USING btree (producto_id);
CREATE INDEX idx_productos_sku ON public.productos USING btree (sku);
CREATE INDEX idx_usuarios_email ON public.usuarios USING btree (email);

-- the ids are used in code: inventario-api/middlewares/authMiddleware.js (ROLES)
INSERT INTO public.roles (id, nombre, descripcion) VALUES
    (1, 'admin',  'Acceso total al sistema'),
    (2, 'cajero', 'Solo puede consultar productos y reducir stock');
SELECT setval('public.roles_id_seq', 2, true);
