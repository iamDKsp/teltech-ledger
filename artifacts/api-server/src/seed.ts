import { db, pool, usersTable, workspacesTable, workspaceMembersTable, financialCategoriesTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { hashPassword } from "./lib/auth";

/**
 * Legacy one-time financial reset (`2026-10-05_reset_financial_module_v4`) permanently disabled.
 * Previously, `drizzle-kit push --force` dropped `system_migrations` (absent from Drizzle schema),
 * causing this migration to re-trigger on subsequent deploys. Kept only as a safe no-op export.
 */
export async function runOneTimeFinancialReset() {
  return;
}

export async function ensureSchemaUpgrades() {
  try {
    // 1. WhatsApp monitoring upgrades
    await pool.query(`
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'outbound';
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS sender_phone TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS sender_name TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS is_read BOOLEAN NOT NULL DEFAULT false;
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_direction ON whatsapp_messages (direction);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_client_id ON whatsapp_messages (client_id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_recipient ON whatsapp_messages (recipient);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_sender_phone ON whatsapp_messages (sender_phone);
    `);

    // 2. Client contract columns upgrade
    await pool.query(`
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS monthly_amount integer;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS billing_day integer;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS contract_status text DEFAULT 'active';
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS contract_start_date timestamp;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS contract_end_date timestamp;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS total_installments integer;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS contract_notes text;
    `);

    // 3. Sales model upgrades (saas_modules, client_sales, sale_items, sale_modules)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS saas_modules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name text NOT NULL,
        description text,
        default_price integer NOT NULL DEFAULT 0,
        is_active boolean NOT NULL DEFAULT true,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS client_sales (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        client_id uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
        title text NOT NULL,
        status text NOT NULL DEFAULT 'active',
        notes text,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS sale_items (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        sale_id uuid NOT NULL REFERENCES client_sales(id) ON DELETE CASCADE,
        kind text NOT NULL,
        label text NOT NULL,
        total_amount integer NOT NULL DEFAULT 0,
        installments_count integer NOT NULL DEFAULT 1,
        first_due_date timestamp,
        payment_mode text NOT NULL DEFAULT 'installments',
        start_mode text,
        billing_day integer NOT NULL DEFAULT 1,
        start_date timestamp,
        end_date timestamp,
        fixed_amount integer,
        generated_through text,
        status text NOT NULL DEFAULT 'active',
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS sale_modules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        sale_item_id uuid NOT NULL REFERENCES sale_items(id) ON DELETE CASCADE,
        module_id uuid NOT NULL REFERENCES saas_modules(id) ON DELETE RESTRICT,
        price integer NOT NULL DEFAULT 0,
        start_date timestamp NOT NULL DEFAULT now(),
        end_date timestamp,
        created_at timestamp NOT NULL DEFAULT now()
      );

      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS sale_id uuid REFERENCES client_sales(id) ON DELETE SET NULL;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS sale_item_id uuid REFERENCES sale_items(id) ON DELETE SET NULL;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS revenue_type text;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS reference_month text;
    `);

    // 4. Team & Commissions upgrades (team_members, team_commissions, seller_id, hunter_id, team_member_id)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS team_members (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        name text NOT NULL,
        email text,
        phone text,
        role text NOT NULL DEFAULT 'vendedor',
        role_title text NOT NULL DEFAULT 'Vendedor',
        base_salary integer NOT NULL DEFAULT 0,
        commission_type text NOT NULL DEFAULT 'first_installment',
        project_percentage integer NOT NULL DEFAULT 0,
        target_clients integer NOT NULL DEFAULT 4,
        target_bonus integer NOT NULL DEFAULT 80000,
        career_level integer NOT NULL DEFAULT 1,
        consecutive_target_months integer NOT NULL DEFAULT 0,
        pix_key text,
        status text NOT NULL DEFAULT 'active',
        notes text,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS team_commissions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        member_id uuid NOT NULL REFERENCES team_members(id) ON DELETE CASCADE,
        sale_id uuid REFERENCES client_sales(id) ON DELETE SET NULL,
        sale_item_id uuid REFERENCES sale_items(id) ON DELETE SET NULL,
        client_id uuid REFERENCES clients(id) ON DELETE SET NULL,
        project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
        type text NOT NULL,
        reference_month text NOT NULL,
        amount integer NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'pending',
        transaction_id uuid REFERENCES financial_transactions(id) ON DELETE SET NULL,
        paid_at timestamp,
        notes text,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );

      ALTER TABLE client_sales ADD COLUMN IF NOT EXISTS seller_id uuid REFERENCES team_members(id) ON DELETE SET NULL;
      ALTER TABLE client_sales ADD COLUMN IF NOT EXISTS hunter_id uuid REFERENCES team_members(id) ON DELETE SET NULL;
      ALTER TABLE financial_transactions ADD COLUMN IF NOT EXISTS team_member_id uuid REFERENCES team_members(id) ON DELETE SET NULL;

      CREATE INDEX IF NOT EXISTS idx_team_members_ws ON team_members(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_team_commissions_ws ON team_commissions(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_team_commissions_member ON team_commissions(member_id);
      CREATE INDEX IF NOT EXISTS idx_team_commissions_ref_month ON team_commissions(reference_month);
      CREATE INDEX IF NOT EXISTS idx_client_sales_seller ON client_sales(seller_id);
      CREATE INDEX IF NOT EXISTS idx_client_sales_hunter ON client_sales(hunter_id);
      CREATE INDEX IF NOT EXISTS idx_fin_tx_team_member ON financial_transactions(team_member_id);
    `);

    // 5. WhatsApp media columns upgrade
    await pool.query(`
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_type TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_url TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_mime_type TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_filename TEXT;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_size INTEGER;
      ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS media_duration INTEGER;
      CREATE INDEX IF NOT EXISTS idx_whatsapp_messages_media_type ON whatsapp_messages (media_type);
    `);

    // 6. Inbound Webhooks & Client Photos upgrades
    await pool.query(`
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS photo_url text;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS photo_version integer NOT NULL DEFAULT 0;
      ALTER TABLE clients ADD COLUMN IF NOT EXISTS photo_source text;
      ALTER TABLE sale_items ADD COLUMN IF NOT EXISTS billing_source text NOT NULL DEFAULT 'ledger';

      CREATE TABLE IF NOT EXISTS inbound_webhook_entities (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        source text NOT NULL,
        kind text NOT NULL,
        external_id text NOT NULL,
        internal_id uuid NOT NULL,
        parent_external_id text,
        version integer NOT NULL,
        payload_hash text NOT NULL,
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS inbound_webhook_entity_identity_uq
        ON inbound_webhook_entities(workspace_id, source, kind, external_id);

      CREATE TABLE IF NOT EXISTS inbound_webhook_events (
        id serial PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        source text NOT NULL,
        event_id text NOT NULL,
        event_type text NOT NULL,
        payload_hash text NOT NULL,
        result jsonb NOT NULL,
        processed_at timestamp NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS inbound_webhook_event_identity_uq
        ON inbound_webhook_events(workspace_id, source, event_id);
    `);

    console.log("  ✅ [Migrations] Schema upgrades aplicados com sucesso.");
  } catch (err) {
    console.error("  ❌ [Migrations] Falha ao verificar/aplicar schema upgrades:", err);
  }
}

export const TELTECH_FOUNDERS = [
  {
    name: "Tarcísio",
    email: "tarcisio@teltech.com.br",
    role: "ceo" as const,
    envPasswordKey: "INITIAL_ADMIN_PASSWORD" as const,
  },
  {
    name: "Lucas",
    email: "lucas@teltech.com.br",
    role: "cto" as const,
    envPasswordKey: "INITIAL_LUCAS_PASSWORD" as const,
  },
] as const;

/**
 * Garante idempotentemente que os dois sócios fundadores (Tarcísio CEO e Lucas CTO)
 * existam em `users` e estejam vinculados em `workspace_members` do workspace ativo,
 * unificando login do front e atores/sócios do MCP.
 */
export async function ensureFoundersInWorkspace(workspaceId: string): Promise<void> {
  const fallbackPassword =
    process.env.INITIAL_LUCAS_PASSWORD ||
    process.env.INITIAL_ADMIN_PASSWORD ||
    "Teltech@2026";
  const syncPassword = process.env.SYNC_FOUNDERS_PASSWORD?.trim();
  const syncedPasswordHash =
    syncPassword && syncPassword.length >= 6 ? await hashPassword(syncPassword) : null;

  for (const founder of TELTECH_FOUNDERS) {
    const emailLower = founder.email.toLowerCase();
    const allUsers = await db
      .select({ id: usersTable.id, name: usersTable.name, email: usersTable.email })
      .from(usersTable);
    let user = allUsers.find((u) => u.email.trim().toLowerCase() === emailLower);

    if (!user) {
      const rawPwd = syncPassword || process.env[founder.envPasswordKey] || fallbackPassword;
      const passwordHash = syncedPasswordHash ?? (await hashPassword(rawPwd));
      const [created] = await db
        .insert(usersTable)
        .values({
          name: founder.name,
          email: emailLower,
          passwordHash,
          mustChangePassword: !syncedPasswordHash,
        })
        .returning({ id: usersTable.id, name: usersTable.name, email: usersTable.email });
      user = created;
      console.log(`  ✅ [Bootstrap] Sócio criado: ${founder.name} (${emailLower}) — papel ${founder.role.toUpperCase()}`);
    } else {
      const updates: Record<string, unknown> = {};
      if (user.name === "Administrador Teltech" && emailLower === "tarcisio@teltech.com.br") {
        updates.name = founder.name;
      }
      if (syncedPasswordHash) {
        updates.passwordHash = syncedPasswordHash;
        updates.mustChangePassword = false;
      }
      if (Object.keys(updates).length > 0) {
        updates.updatedAt = new Date();
        await db
          .update(usersTable)
          .set(updates)
          .where(eq(usersTable.id, user.id));
        if (syncedPasswordHash) {
          console.log(`  ✅ [Bootstrap] Senha sincronizada via SYNC_FOUNDERS_PASSWORD: ${founder.name} (${emailLower})`);
        }
      }
    }

    const [membership] = await db
      .select({ id: workspaceMembersTable.id, role: workspaceMembersTable.role })
      .from(workspaceMembersTable)
      .where(and(eq(workspaceMembersTable.workspaceId, workspaceId), eq(workspaceMembersTable.userId, user.id)))
      .limit(1);

    if (!membership) {
      await db.insert(workspaceMembersTable).values({
        workspaceId,
        userId: user.id,
        role: founder.role,
      });
      console.log(`  ✅ [Bootstrap] Sócio vinculado ao workspace: ${founder.name} (${founder.role.toUpperCase()})`);
    } else if (membership.role !== founder.role) {
      await db
        .update(workspaceMembersTable)
        .set({ role: founder.role })
        .where(eq(workspaceMembersTable.id, membership.id));
    }
  }
}

export async function bootstrapWorkspace() {
  console.log("🌱 Checking workspace bootstrap...");
  await ensureSchemaUpgrades();

  // Check if workspace exists
  const [existingWs] = await db
    .select({ id: workspacesTable.id })
    .from(workspacesTable)
    .where(eq(workspacesTable.slug, "teltech"))
    .limit(1);

  let workspaceId = existingWs?.id;

  // Check if any users exist
  const existingUsers = await db.select({ id: usersTable.id, email: usersTable.email }).from(usersTable).limit(5);

  if (!existingWs) {
    // If no users exist, create initial founders (Tarcísio CEO + Lucas CTO)
    let ownerId: string;

    if (existingUsers.length === 0) {
      const initialPassword =
        process.env.INITIAL_ADMIN_PASSWORD || (process.env.NODE_ENV === "production" ? "Teltech@2026" : "teltech2026");
      const passwordHash = await hashPassword(initialPassword);
      const [tarcisio] = await db
        .insert(usersTable)
        .values({ name: "Tarcísio", email: "tarcisio@teltech.com.br", passwordHash, mustChangePassword: true })
        .returning({ id: usersTable.id });

      const lucasPassword = process.env.INITIAL_LUCAS_PASSWORD || initialPassword;
      const lucasHash = lucasPassword === initialPassword ? passwordHash : await hashPassword(lucasPassword);
      await db
        .insert(usersTable)
        .values({ name: "Lucas", email: "lucas@teltech.com.br", passwordHash: lucasHash, mustChangePassword: true })
        .onConflictDoNothing();

      ownerId = tarcisio.id;
      console.log(`  ✅ [Bootstrap] Created initial founders (Tarcísio CEO, Lucas CTO)`);
    } else {
      ownerId = existingUsers[0].id;
    }

    const [ws] = await db
      .insert(workspacesTable)
      .values({ name: "Teltech", slug: "teltech", ownerId })
      .returning({ id: workspacesTable.id });

    workspaceId = ws.id;
    console.log(`  ✅ [Bootstrap] Created Teltech workspace`);
  }

  // Always guarantee both founders (Tarcísio CEO and Lucas CTO) exist & belong to the workspace
  if (workspaceId) {
    await ensureFoundersInWorkspace(workspaceId);
  }

  // Seed default financial categories (taxonomy, no financial balances)
  if (workspaceId) {
    const existingCategories = await db
      .select({ id: financialCategoriesTable.id })
      .from(financialCategoriesTable)
      .where(eq(financialCategoriesTable.workspaceId, workspaceId))
      .limit(1);

    if (existingCategories.length === 0) {
      const DEFAULT_CATEGORIES = [
        { name: "Receita SaaS",     color: "#7C5AC2", type: "inflow" as const },
        { name: "Projeto",          color: "#3B82F6", type: "inflow" as const },
        { name: "Consultoria",      color: "#10B981", type: "inflow" as const },
        { name: "Infraestrutura",   color: "#F59E0B", type: "outflow" as const },
        { name: "Marketing",        color: "#EC4899", type: "outflow" as const },
        { name: "Pró-labore",       color: "#8B5CF6", type: "outflow" as const },
        { name: "Ferramentas/SaaS", color: "#14B8A6", type: "outflow" as const },
        { name: "Outros",           color: "#6B7280", type: "both" as const },
      ];
      await db.insert(financialCategoriesTable).values(
        DEFAULT_CATEGORIES.map(c => ({ ...c, workspaceId: workspaceId!, isDefault: true }))
      );
      console.log(`  ✅ [Bootstrap] Initialized ${DEFAULT_CATEGORIES.length} financial categories`);
    }
  }

  // Legacy one-time reset permanently retired — never wipe production financial data on deploy.

  // Only run demo data seed if explicitly enabled in non-production
  if (process.env.NODE_ENV !== "production" && process.env.SEED_DEMO_DATA === "true" && workspaceId) {
    await seedDemoData(workspaceId);
  }

  console.log("🌱 Workspace bootstrap complete.");
}

async function seedDemoData(workspaceId: string) {
  if (process.env.NODE_ENV === "production") return;

  const { financialAccountsTable, financialApprovalRulesTable, financialSettingsTable } = await import("@workspace/db");

  // Approval rules default
  const existingRules = await db.select({ id: financialApprovalRulesTable.id }).from(financialApprovalRulesTable).where(eq(financialApprovalRulesTable.workspaceId, workspaceId)).limit(1);
  if (existingRules.length === 0) {
    await db.insert(financialApprovalRulesTable).values({
      workspaceId,
      maxAutoApprovalAmount: 50000, // R$ 500
      ceoThresholdAmount: 300000,   // R$ 3.000
    });
  }

  // Financial settings default
  const existingSettings = await db.select({ id: financialSettingsTable.id }).from(financialSettingsTable).where(eq(financialSettingsTable.workspaceId, workspaceId)).limit(1);
  if (existingSettings.length === 0) {
    await db.insert(financialSettingsTable).values({
      workspaceId,
      taxRatePercent: 600, // 6%
      emergencyReserveTarget: 0, // Configurável (0 = não configurada)
    });
  }

  console.log("  ✅ [Demo Seed] Configurações de desenvolvimento verificadas");
}

// Backward compatibility export
export const seedUsers = bootstrapWorkspace;


