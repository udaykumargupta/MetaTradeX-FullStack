-- The MetaTradeX schema, as Hibernate created it for the Spring Boot backend (ddl-auto=update).
--
-- Idempotent: on a fresh database (e.g. Neon) it creates everything; on a database the Java app already uses
-- every statement is a no-op (IF NOT EXISTS everywhere), so both backends can share one database.
-- Never edit this file after it has run anywhere (sqlx records its checksum); add 0002_*.sql instead.
--
-- Ids: tables with a *_seq sequence and no column default take ids from `nextval('<table>_seq')` (Hibernate's
-- pooled optimizer, INCREMENT BY 50: use the returned value as the id). The demo tables and exchange_key use
-- identity columns.

-- Sequences ---------------------------------------------------------------------------------------------------

CREATE SEQUENCE IF NOT EXISTS asset_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;
CREATE SEQUENCE IF NOT EXISTS order_item_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;
CREATE SEQUENCE IF NOT EXISTS orders_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;
CREATE SEQUENCE IF NOT EXISTS payment_details_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;
CREATE SEQUENCE IF NOT EXISTS payment_order_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;
CREATE SEQUENCE IF NOT EXISTS user_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;
CREATE SEQUENCE IF NOT EXISTS verification_code_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;
CREATE SEQUENCE IF NOT EXISTS wallet_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;
CREATE SEQUENCE IF NOT EXISTS wallet_transaction_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;
CREATE SEQUENCE IF NOT EXISTS watch_list_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;
CREATE SEQUENCE IF NOT EXISTS withdrawal_seq START WITH 1 INCREMENT BY 50 NO MINVALUE NO MAXVALUE CACHE 1;

-- Users and coins (referenced by most tables) ------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS "user" (
    id bigint NOT NULL,
    email character varying(255),
    full_name character varying(255),
    password character varying(255),
    role smallint,
    is_enabled boolean,
    send_to smallint,
    CONSTRAINT user_pkey PRIMARY KEY (id),
    CONSTRAINT user_role_check CHECK (((role >= 0) AND (role <= 1))),
    CONSTRAINT user_send_to_check CHECK (((send_to >= 0) AND (send_to <= 1)))
);

CREATE TABLE IF NOT EXISTS coin (
    id character varying(255) NOT NULL,
    ath double precision NOT NULL,
    ath_change_percentage double precision NOT NULL,
    ath_date character varying(255),
    atl double precision NOT NULL,
    atl_change_percentage double precision NOT NULL,
    atl_date character varying(255),
    circulating_supply bigint NOT NULL,
    current_price double precision NOT NULL,
    fully_diluted_valuation bigint NOT NULL,
    high24h double precision NOT NULL,
    image character varying(255),
    last_updated character varying(255),
    low24h double precision NOT NULL,
    market_cap double precision NOT NULL,
    market_cap_change24h double precision NOT NULL,
    market_cap_change_percentage24h double precision NOT NULL,
    market_cap_rank integer NOT NULL,
    max_supply bigint NOT NULL,
    name character varying(255),
    price_change24h double precision NOT NULL,
    price_change_percentage24h double precision NOT NULL,
    roi character varying(255),
    symbol character varying(255),
    total_supply double precision NOT NULL,
    total_volume double precision NOT NULL,
    CONSTRAINT coin_pkey PRIMARY KEY (id)
);

-- Paper trading, wallet, payments ------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS asset (
    id bigint NOT NULL,
    buy_price double precision NOT NULL,
    quantity double precision NOT NULL,
    coin_id character varying(255),
    user_id bigint,
    CONSTRAINT asset_pkey PRIMARY KEY (id),
    CONSTRAINT fk4fbggwnyleunvc740bpomxadq FOREIGN KEY (coin_id) REFERENCES coin(id),
    CONSTRAINT fk62uwg8bxhkb6rq0r79mk0onsd FOREIGN KEY (user_id) REFERENCES "user"(id)
);

CREATE TABLE IF NOT EXISTS orders (
    id bigint NOT NULL,
    order_type smallint NOT NULL,
    price numeric(38,2) NOT NULL,
    status smallint NOT NULL,
    "timestamp" timestamp(6) without time zone,
    user_id bigint,
    CONSTRAINT orders_pkey PRIMARY KEY (id),
    CONSTRAINT orders_order_type_check CHECK (((order_type >= 0) AND (order_type <= 1))),
    CONSTRAINT orders_status_check CHECK (((status >= 0) AND (status <= 5))),
    CONSTRAINT fkc9y7efm9h61q97rlnlkb3stbj FOREIGN KEY (user_id) REFERENCES "user"(id)
);

CREATE TABLE IF NOT EXISTS order_item (
    id bigint NOT NULL,
    buy_price double precision NOT NULL,
    quantity double precision NOT NULL,
    sell_price double precision NOT NULL,
    coin_id character varying(255),
    order_id bigint,
    CONSTRAINT order_item_pkey PRIMARY KEY (id),
    CONSTRAINT uk5gjhq2fmknk50h8859nf0bcmx UNIQUE (order_id),
    CONSTRAINT fkig6jwdbdicfc5jqjcebh9kay6 FOREIGN KEY (coin_id) REFERENCES coin(id),
    CONSTRAINT fkt4dc2r9nbvbujrljv3e23iibt FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE TABLE IF NOT EXISTS payment_details (
    id bigint NOT NULL,
    account_holder_name character varying(255),
    account_number character varying(255),
    bank_name character varying(255),
    ifsc character varying(255),
    user_id bigint,
    CONSTRAINT payment_details_pkey PRIMARY KEY (id),
    CONSTRAINT ukftmdern5yhl6mf0yssqvjm5iq UNIQUE (user_id),
    CONSTRAINT fkdt3hxtmgpaf34nw907k9p7ffo FOREIGN KEY (user_id) REFERENCES "user"(id)
);

CREATE TABLE IF NOT EXISTS payment_order (
    id bigint NOT NULL,
    amount bigint,
    payment_method smallint,
    status smallint,
    user_id bigint,
    CONSTRAINT payment_order_pkey PRIMARY KEY (id),
    CONSTRAINT payment_order_payment_method_check CHECK (((payment_method >= 0) AND (payment_method <= 1))),
    CONSTRAINT payment_order_status_check CHECK (((status >= 0) AND (status <= 2))),
    CONSTRAINT fk28i4n8k5f55oi7sy4vk6yn7vo FOREIGN KEY (user_id) REFERENCES "user"(id)
);

CREATE TABLE IF NOT EXISTS wallet (
    id bigint NOT NULL,
    balance numeric(38,2),
    user_id bigint,
    CONSTRAINT wallet_pkey PRIMARY KEY (id),
    CONSTRAINT uk2pxyj0ctu0h43k3uj0757utwy UNIQUE (user_id),
    CONSTRAINT fk4einunw201juc3ud6hqeyeb8l FOREIGN KEY (user_id) REFERENCES "user"(id)
);

CREATE TABLE IF NOT EXISTS wallet_transaction (
    id bigint NOT NULL,
    amount bigint,
    date date,
    description character varying(255),
    purpose character varying(255),
    reference_id bigint,
    "timestamp" timestamp(6) without time zone,
    transfer_id character varying(255),
    type smallint,
    wallet_id bigint,
    CONSTRAINT wallet_transaction_pkey PRIMARY KEY (id),
    CONSTRAINT wallet_transaction_type_check CHECK (((type >= 0) AND (type <= 4))),
    CONSTRAINT fk6cnvafp3a0xhbs0eh9w26sett FOREIGN KEY (wallet_id) REFERENCES wallet(id)
);

CREATE TABLE IF NOT EXISTS watch_list (
    id bigint NOT NULL,
    user_id bigint,
    CONSTRAINT watch_list_pkey PRIMARY KEY (id),
    CONSTRAINT ukq2gg17w8wffsu846tnjccvd3s UNIQUE (user_id),
    CONSTRAINT fkq82jaqpkenitcajx6c6l6gpjm FOREIGN KEY (user_id) REFERENCES "user"(id)
);

CREATE TABLE IF NOT EXISTS watch_list_coins (
    watch_list_id bigint NOT NULL,
    coins_id character varying(255) NOT NULL,
    CONSTRAINT fk97jgrq6nlp46nl88b1e54j4q3 FOREIGN KEY (coins_id) REFERENCES coin(id),
    CONSTRAINT fkiktvrphafua2il78qpxni7h58 FOREIGN KEY (watch_list_id) REFERENCES watch_list(id)
);

CREATE TABLE IF NOT EXISTS withdrawal (
    id bigint NOT NULL,
    amount bigint,
    date timestamp(6) without time zone,
    status smallint,
    user_id bigint,
    CONSTRAINT withdrawal_pkey PRIMARY KEY (id),
    CONSTRAINT withdrawal_status_check CHECK (((status >= 0) AND (status <= 2))),
    CONSTRAINT fk5qv1o0hswfi9jwr9dwxqiaarr FOREIGN KEY (user_id) REFERENCES "user"(id)
);

-- Sign-in codes ------------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS forgot_password_token (
    id character varying(255) NOT NULL,
    otp character varying(255),
    send_to character varying(255),
    verification_type smallint,
    user_id bigint,
    CONSTRAINT forgot_password_token_pkey PRIMARY KEY (id),
    CONSTRAINT uksepmpoy4x5xo34e9ver1f893 UNIQUE (user_id),
    CONSTRAINT forgot_password_token_verification_type_check CHECK (((verification_type >= 0) AND (verification_type <= 1))),
    CONSTRAINT fkfw82an1hmatv28ltk8a9yihwn FOREIGN KEY (user_id) REFERENCES "user"(id)
);

CREATE TABLE IF NOT EXISTS two_factor_otp (
    id character varying(255) NOT NULL,
    jwt character varying(255),
    otp character varying(255),
    user_id bigint,
    CONSTRAINT two_factor_otp_pkey PRIMARY KEY (id),
    CONSTRAINT uktqiaywmtu2kqsgl181phvtf5g UNIQUE (user_id),
    CONSTRAINT fk6cmv45mog8xg31m6gja8tf9j4 FOREIGN KEY (user_id) REFERENCES "user"(id)
);

-- The one deliberate change from Hibernate's schema: a JWT for a long email address can exceed 255 characters.
-- Widening varchar to text is safe for the Java app too, and a no-op once done.
ALTER TABLE two_factor_otp ALTER COLUMN jwt TYPE text;

CREATE TABLE IF NOT EXISTS verification_code (
    id bigint NOT NULL,
    email character varying(255),
    mobile character varying(255),
    otp character varying(255),
    verification_type smallint,
    user_id bigint,
    CONSTRAINT verification_code_pkey PRIMARY KEY (id),
    CONSTRAINT uk1ejhp96k1p1tktgl6urim27mj UNIQUE (user_id),
    CONSTRAINT verification_code_verification_type_check CHECK (((verification_type >= 0) AND (verification_type <= 1))),
    CONSTRAINT fkgmo1hhhgekmhyeb5dg17eryln FOREIGN KEY (user_id) REFERENCES "user"(id)
);

-- Demo trading -------------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS demo_account (
    id bigint GENERATED BY DEFAULT AS IDENTITY NOT NULL,
    balance numeric(30,10) NOT NULL,
    created_at timestamp(6) with time zone,
    reset_at timestamp(6) with time zone,
    user_id bigint NOT NULL,
    CONSTRAINT demo_account_pkey PRIMARY KEY (id),
    CONSTRAINT uki0g05gjrsi3v0eq0cfkq4b9c2 UNIQUE (user_id),
    CONSTRAINT fkl85w8a6j1m35nuowf2s6rxkod FOREIGN KEY (user_id) REFERENCES "user"(id)
);

CREATE TABLE IF NOT EXISTS demo_order (
    id bigint GENERATED BY DEFAULT AS IDENTITY NOT NULL,
    avg_price numeric(30,10),
    category character varying(8) NOT NULL,
    created_at timestamp(6) with time zone NOT NULL,
    fee numeric(30,10) NOT NULL,
    filled_qty numeric(30,10) NOT NULL,
    order_id character varying(40) NOT NULL,
    order_type character varying(16) NOT NULL,
    qty numeric(30,10) NOT NULL,
    realised_pnl numeric(30,10) NOT NULL,
    reject_reason character varying(120),
    side character varying(4) NOT NULL,
    status character varying(12) NOT NULL,
    symbol character varying(32) NOT NULL,
    user_id bigint NOT NULL,
    value numeric(30,10) NOT NULL,
    leverage integer,
    price numeric(30,10),
    reduce_only boolean,
    stop_loss numeric(30,10),
    stop_order_type character varying(12),
    take_profit numeric(30,10),
    time_in_force character varying(8),
    trigger_price numeric(30,10),
    updated_at timestamp(6) with time zone,
    CONSTRAINT demo_order_pkey PRIMARY KEY (id),
    CONSTRAINT ukt9l65wqdjaigu8x5jjja9v3lj UNIQUE (order_id)
);

-- Columns added to demo_order after its first version (no-ops on a fresh database).
ALTER TABLE demo_order ADD COLUMN IF NOT EXISTS leverage integer;
ALTER TABLE demo_order ADD COLUMN IF NOT EXISTS price numeric(30,10);
ALTER TABLE demo_order ADD COLUMN IF NOT EXISTS reduce_only boolean;
ALTER TABLE demo_order ADD COLUMN IF NOT EXISTS stop_loss numeric(30,10);
ALTER TABLE demo_order ADD COLUMN IF NOT EXISTS stop_order_type character varying(12);
ALTER TABLE demo_order ADD COLUMN IF NOT EXISTS take_profit numeric(30,10);
ALTER TABLE demo_order ADD COLUMN IF NOT EXISTS time_in_force character varying(8);
ALTER TABLE demo_order ADD COLUMN IF NOT EXISTS trigger_price numeric(30,10);
ALTER TABLE demo_order ADD COLUMN IF NOT EXISTS updated_at timestamp(6) with time zone;

CREATE INDEX IF NOT EXISTS idx2kaiqt7oaabiv4523gm97q975 ON demo_order USING btree (user_id, symbol);
CREATE INDEX IF NOT EXISTS idxd6bb05hy3x6iod5mqj6ker36p ON demo_order USING btree (status);

CREATE TABLE IF NOT EXISTS demo_position (
    id bigint GENERATED BY DEFAULT AS IDENTITY NOT NULL,
    avg_price numeric(30,10) NOT NULL,
    base character varying(24) NOT NULL,
    category character varying(8) NOT NULL,
    leverage integer NOT NULL,
    side character varying(4) NOT NULL,
    size numeric(30,10) NOT NULL,
    symbol character varying(32) NOT NULL,
    user_id bigint NOT NULL,
    stop_loss numeric(30,10),
    take_profit numeric(30,10),
    tpsl_updated_at timestamp(6) with time zone,
    updated_at timestamp(6) with time zone,
    CONSTRAINT demo_position_pkey PRIMARY KEY (id),
    CONSTRAINT uki8rpexbgmo3yl47ub1v93njpx UNIQUE (user_id, category, symbol)
);

-- Columns added to demo_position after its first version (no-ops on a fresh database).
ALTER TABLE demo_position ADD COLUMN IF NOT EXISTS stop_loss numeric(30,10);
ALTER TABLE demo_position ADD COLUMN IF NOT EXISTS take_profit numeric(30,10);
ALTER TABLE demo_position ADD COLUMN IF NOT EXISTS tpsl_updated_at timestamp(6) with time zone;
ALTER TABLE demo_position ADD COLUMN IF NOT EXISTS updated_at timestamp(6) with time zone;

-- Testnet API keys ---------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS exchange_key (
    id bigint GENERATED BY DEFAULT AS IDENTITY NOT NULL,
    api_key character varying(128) NOT NULL,
    connected_at timestamp(6) with time zone,
    permissions character varying(512),
    secret_encrypted character varying(1024) NOT NULL,
    user_id bigint NOT NULL,
    CONSTRAINT exchange_key_pkey PRIMARY KEY (id),
    CONSTRAINT uk4023q2doyqtuosoxees35g0jd UNIQUE (user_id),
    CONSTRAINT fktooyuslcen2dxfy6ljfkcxpwb FOREIGN KEY (user_id) REFERENCES "user"(id)
);
