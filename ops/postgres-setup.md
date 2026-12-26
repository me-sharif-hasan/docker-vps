# PostgreSQL for free user databases

One-time setup on the machine that runs the labs API. Needs sudo. Nothing
here is applied by the code.

Replace `PUBLIC_IP`, `db.example.com` and `CHOOSE_A_LONG_PASSWORD`.

## 1. Install

```bash
sudo apt install postgresql
```

## 2. Limited role for the API (not a superuser)

```bash
sudo -u postgres psql <<'SQL'
CREATE ROLE sk_provisioner LOGIN CREATEDB CREATEROLE PASSWORD 'CHOOSE_A_LONG_PASSWORD';
GRANT pg_signal_backend, pg_read_all_stats TO sk_provisioner;
REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE template1 FROM PUBLIC;
GRANT CONNECT ON DATABASE postgres TO sk_provisioner;
SQL
```

## 3. Memory and disk limits (`postgresql.conf`)

```
listen_addresses = '*'
max_connections = 100
shared_buffers = 128MB
work_mem = 4MB
maintenance_work_mem = 32MB
temp_file_limit = 50MB            # users cannot override this
statement_timeout = 30s           # default only, users can override
idle_in_transaction_session_timeout = 60s
max_parallel_workers_per_gather = 0
max_wal_size = 512MB
ssl = on
ssl_cert_file = '/etc/postgresql/certs/fullchain.pem'
ssl_key_file = '/etc/postgresql/certs/privkey.pem'
password_encryption = scram-sha-256
```

Cap the whole service so it cannot starve the labs:

```bash
sudo systemctl edit postgresql@.service
# [Service]
# MemoryHigh=640M
# MemoryMax=768M
```

## 4. Who may connect (`pg_hba.conf`)

Order matters: the first matching line wins. Lab containers reach the host
from its own addresses, so those are refused for everyone but the API.

```
local   all   postgres                          peer
host    all   sk_provisioner   127.0.0.1/32     scram-sha-256
host    all   all              127.0.0.0/8      reject
host    all   all              ::1/128          reject
host    all   all              PUBLIC_IP/32     reject
host    all   sk_provisioner   all              reject
hostssl all   all              0.0.0.0/0        scram-sha-256
hostssl all   all              ::/0             scram-sha-256
```

Check from inside a lab that `psql "host=db.example.com user=x dbname=x"` is
refused before turning the feature on. If the machine has other addresses
(private or IPv6), add a reject line for each.

## 5. API settings

`.env`:

```
PG_ADMIN_URL=postgres://sk_provisioner:CHOOSE_A_LONG_PASSWORD@127.0.0.1:5432/postgres
```

For emailed backups and warnings (Resend, with a verified domain):

```
MAIL_WEBHOOK_URL=https://api.resend.com/emails
MAIL_WEBHOOK_TOKEN=the_resend_api_key
MAIL_FROM=ServerKit <databases@example.com>
```

Backups use `pg_dump` from the same machine, which the package above installs.

`npm install`, build both panels, restart. Then in the admin panel, under
Databases, set the address and switch the feature on.

Open port 5432 in the firewall only after step 4 is in place.

## Not covered yet

Backups of user databases. Add a nightly `pg_dump` to R2 before real users
depend on this.
