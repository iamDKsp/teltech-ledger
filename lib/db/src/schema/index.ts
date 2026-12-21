import { pgTable, text, varchar, serial, timestamp, integer, boolean, pgEnum, uuid, uniqueIndex, jsonb, type AnyPgColumn } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { relations } from "drizzle-orm";

// ─── Enums ────────────────────────────────────────────────────────────────────

export const roleEnum = pgEnum("role", ["owner", "admin", "member", "viewer", "ceo", "cto", "cmo"]);
export const priorityEnum = pgEnum("priority", ["low", "normal", "high", "urgent"]);
export const tagColorEnum = pgEnum("tag_color", ["purple", "yellow", "gray", "blue", "pink", "red"]);

// ─── Users ────────────────────────────────────────────────────────────────────

export const usersTable = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  avatarUrl: text("avatar_url"),
  phone: text("phone"),
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertUserSchema = createInsertSchema(usersTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof usersTable.$inferSelect;

// ─── Workspaces ───────────────────────────────────────────────────────────────

export const workspacesTable = pgTable("workspaces", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  ownerId: uuid("owner_id").notNull().references(() => usersTable.id, { onDelete: "restrict" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const insertWorkspaceSchema = createInsertSchema(workspacesTable).omit({ id: true, createdAt: true });
export type InsertWorkspace = z.infer<typeof insertWorkspaceSchema>;
export type Workspace = typeof workspacesTable.$inferSelect;

// ─── Workspace Members ────────────────────────────────────────────────────────

export const workspaceMembersTable = pgTable("workspace_members", {
  id: serial("id").primaryKey(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  role: roleEnum("role").notNull().default("member"),
  joinedAt: timestamp("joined_at").notNull().defaultNow(),
});

export type WorkspaceMember = typeof workspaceMembersTable.$inferSelect;

// ─── Projects ─────────────────────────────────────────────────────────────────

export const projectsTable = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  color: text("color").notNull().default("#7C5AC2"),
  icon: text("icon"),
  isFavorite: boolean("is_favorite").notNull().default(false),
  status: text("status").notNull().default("Em planejamento"),
  createdBy: uuid("created_by").notNull().references(() => usersTable.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertProjectSchema = createInsertSchema(projectsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertProject = z.infer<typeof insertProjectSchema>;
export type Project = typeof projectsTable.$inferSelect;

// ─── Columns ──────────────────────────────────────────────────────────────────

export const columnsTable = pgTable("columns", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull().references(() => projectsTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  position: integer("position").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const insertColumnSchema = createInsertSchema(columnsTable).omit({ id: true, createdAt: true });
export type InsertColumn = z.infer<typeof insertColumnSchema>;
export type Column = typeof columnsTable.$inferSelect;

// ─── Tasks ────────────────────────────────────────────────────────────────────

export const tasksTable = pgTable("tasks", {
  id: uuid("id").primaryKey().defaultRandom(),
  columnId: uuid("column_id").notNull().references(() => columnsTable.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").notNull().references(() => projectsTable.id, { onDelete: "cascade" }),
  // Cliente específico dentro do projeto (opcional — filtragem por cliente)
  clientId: uuid("client_id").references(() => clientsTable.id, { onDelete: "set null" }),
  title: text("title").notNull().default(""),
  description: text("description"),
  priority: priorityEnum("priority").notNull().default("normal"),
  dueDate: timestamp("due_date"),
  estimatedHours: integer("estimated_hours"),
  coverImageUrl: text("cover_image_url"),
  position: integer("position").notNull().default(0),
  createdBy: uuid("created_by").notNull().references(() => usersTable.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertTaskSchema = createInsertSchema(tasksTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertTask = z.infer<typeof insertTaskSchema>;
export type Task = typeof tasksTable.$inferSelect;

// ─── Task Assignees ───────────────────────────────────────────────────────────

export const taskAssigneesTable = pgTable("task_assignees", {
  id: serial("id").primaryKey(),
  taskId: uuid("task_id").notNull().references(() => tasksTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  assignedAt: timestamp("assigned_at").notNull().defaultNow(),
});

export type TaskAssignee = typeof taskAssigneesTable.$inferSelect;

// ─── Tags ─────────────────────────────────────────────────────────────────────

export const tagsTable = pgTable("tags", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull().references(() => projectsTable.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  color: tagColorEnum("color").notNull().default("gray"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const insertTagSchema = createInsertSchema(tagsTable).omit({ id: true, createdAt: true });
export type InsertTag = z.infer<typeof insertTagSchema>;
export type Tag = typeof tagsTable.$inferSelect;

// ─── Task Tags ────────────────────────────────────────────────────────────────

export const taskTagsTable = pgTable("task_tags", {
  id: serial("id").primaryKey(),
  taskId: uuid("task_id").notNull().references(() => tasksTable.id, { onDelete: "cascade" }),
  tagId: uuid("tag_id").notNull().references(() => tagsTable.id, { onDelete: "cascade" }),
});

export type TaskTag = typeof taskTagsTable.$inferSelect;

// ─── Subtasks ─────────────────────────────────────────────────────────────────

export const subtasksTable = pgTable("subtasks", {
  id: uuid("id").primaryKey().defaultRandom(),
  taskId: uuid("task_id").notNull().references(() => tasksTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  completed: boolean("completed").notNull().default(false),
  position: integer("position").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const insertSubtaskSchema = createInsertSchema(subtasksTable).omit({ id: true, createdAt: true });
export type InsertSubtask = z.infer<typeof insertSubtaskSchema>;
export type Subtask = typeof subtasksTable.$inferSelect;

// ─── Comments ─────────────────────────────────────────────────────────────────

export const commentsTable = pgTable("comments", {
  id: uuid("id").primaryKey().defaultRandom(),
  taskId: uuid("task_id").notNull().references(() => tasksTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  attachmentUrl: text("attachment_url"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertCommentSchema = createInsertSchema(commentsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertComment = z.infer<typeof insertCommentSchema>;
export type Comment = typeof commentsTable.$inferSelect;

// ─── Task Attachments ─────────────────────────────────────────────────────────

export const taskAttachmentsTable = pgTable("task_attachments", {
  id: uuid("id").primaryKey().defaultRandom(),
  taskId: uuid("task_id").notNull().references(() => tasksTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  fileName: text("file_name").notNull(),
  fileUrl: text("file_url").notNull(),
  fileSize: integer("file_size"), // in bytes
  fileType: text("file_type").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type TaskAttachment = typeof taskAttachmentsTable.$inferSelect;

// ─── Comment Likes ────────────────────────────────────────────────────────────

export const commentLikesTable = pgTable("comment_likes", {
  id: serial("id").primaryKey(),
  commentId: uuid("comment_id").notNull().references(() => commentsTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  isLike: boolean("is_like").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type CommentLike = typeof commentLikesTable.$inferSelect;

// ─── Activity Logs ────────────────────────────────────────────────────────────

export const activityLogsTable = pgTable("activity_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  taskId: uuid("task_id").notNull().references(() => tasksTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => usersTable.id, { onDelete: "set null" }),
  action: text("action").notNull(), // e.g. "moved_to", "added_comment", "created", "changed_priority"
  metadata: text("metadata"), // JSON string with contextual data
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type ActivityLog = typeof activityLogsTable.$inferSelect;

// ─── Task Timers ──────────────────────────────────────────────────────────────

export const taskTimersTable = pgTable("task_timers", {
  id: uuid("id").primaryKey().defaultRandom(),
  taskId: uuid("task_id").notNull().references(() => tasksTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  startedAt: timestamp("started_at").notNull().defaultNow(),
  stoppedAt: timestamp("stopped_at"),
  durationSeconds: integer("duration_seconds"), // filled on stop
});

export type TaskTimer = typeof taskTimersTable.$inferSelect;

// ─── Meetings ─────────────────────────────────────────────────────────────────

export const meetingsTable = pgTable("meetings", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").references(() => projectsTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  description: text("description"),
  location: text("location"),
  startTime: timestamp("start_time").notNull(),
  endTime: timestamp("end_time").notNull(),
  color: text("color").notNull().default("purple"),
  createdBy: uuid("created_by").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertMeetingSchema = createInsertSchema(meetingsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertMeeting = z.infer<typeof insertMeetingSchema>;
export type Meeting = typeof meetingsTable.$inferSelect;

// ─── Meeting Participants ──────────────────────────────────────────────────────

export const meetingParticipantsTable = pgTable("meeting_participants", {
  id: serial("id").primaryKey(),
  meetingId: uuid("meeting_id").notNull().references(() => meetingsTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  joinedAt: timestamp("joined_at").notNull().defaultNow(),
});

export type MeetingParticipant = typeof meetingParticipantsTable.$inferSelect;

// ─── Project Messages ─────────────────────────────────────────────────────────

export const projectMessagesTable = pgTable("project_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id").notNull().references(() => projectsTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type ProjectMessage = typeof projectMessagesTable.$inferSelect;

// ─── Goals / OKRs ─────────────────────────────────────────────────────────────

export const goalsTable = pgTable("goals", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  description: text("description"),
  type: text("type").notNull().default("objective"), // "objective" | "key_result"
  parentId: uuid("parent_id"), // self-reference for key results under objectives
  ownerId: uuid("owner_id").notNull().references(() => usersTable.id),
  targetValue: integer("target_value").default(100),
  currentValue: integer("current_value").default(0),
  unit: text("unit").default("%"), // "%", "R$", "un", etc.
  startDate: timestamp("start_date"),
  endDate: timestamp("end_date"),
  status: text("status").notNull().default("active"), // "active" | "completed" | "cancelled"
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertGoalSchema = createInsertSchema(goalsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertGoal = z.infer<typeof insertGoalSchema>;
export type Goal = typeof goalsTable.$inferSelect;

// ─── Relations ────────────────────────────────────────────────────────────────

export const usersRelations = relations(usersTable, ({ many }) => ({
  workspaceMembers: many(workspaceMembersTable),
  taskAssignees: many(taskAssigneesTable),
  comments: many(commentsTable),
  commentLikes: many(commentLikesTable),
  timers: many(taskTimersTable),
  meetingsCreated: many(meetingsTable),
  meetingParticipations: many(meetingParticipantsTable),
}));

export const workspacesRelations = relations(workspacesTable, ({ one, many }) => ({
  owner: one(usersTable, { fields: [workspacesTable.ownerId], references: [usersTable.id] }),
  members: many(workspaceMembersTable),
  projects: many(projectsTable),
  meetings: many(meetingsTable),
}));

export const projectsRelations = relations(projectsTable, ({ one, many }) => ({
  workspace: one(workspacesTable, { fields: [projectsTable.workspaceId], references: [workspacesTable.id] }),
  creator: one(usersTable, { fields: [projectsTable.createdBy], references: [usersTable.id] }),
  columns: many(columnsTable),
  tasks: many(tasksTable),
  tags: many(tagsTable),
  meetings: many(meetingsTable),
  clients: many(clientsTable),
  contracts: many(clientContractsTable),
}));

export const columnsRelations = relations(columnsTable, ({ one, many }) => ({
  project: one(projectsTable, { fields: [columnsTable.projectId], references: [projectsTable.id] }),
  tasks: many(tasksTable),
}));

export const tasksRelations = relations(tasksTable, ({ one, many }) => ({
  column: one(columnsTable, { fields: [tasksTable.columnId], references: [columnsTable.id] }),
  project: one(projectsTable, { fields: [tasksTable.projectId], references: [projectsTable.id] }),
  client: one(clientsTable, { fields: [tasksTable.clientId], references: [clientsTable.id] }),
  creator: one(usersTable, { fields: [tasksTable.createdBy], references: [usersTable.id] }),
  assignees: many(taskAssigneesTable),
  tags: many(taskTagsTable),
  subtasks: many(subtasksTable),
  comments: many(commentsTable),
  activities: many(activityLogsTable),
  timers: many(taskTimersTable),
  attachments: many(taskAttachmentsTable),
}));

export const commentsRelations = relations(commentsTable, ({ one, many }) => ({
  task: one(tasksTable, { fields: [commentsTable.taskId], references: [tasksTable.id] }),
  user: one(usersTable, { fields: [commentsTable.userId], references: [usersTable.id] }),
  likes: many(commentLikesTable),
}));

export const commentLikesRelations = relations(commentLikesTable, ({ one }) => ({
  comment: one(commentsTable, { fields: [commentLikesTable.commentId], references: [commentsTable.id] }),
  user: one(usersTable, { fields: [commentLikesTable.userId], references: [usersTable.id] }),
}));

export const taskAttachmentsRelations = relations(taskAttachmentsTable, ({ one }) => ({
  task: one(tasksTable, { fields: [taskAttachmentsTable.taskId], references: [tasksTable.id] }),
  user: one(usersTable, { fields: [taskAttachmentsTable.userId], references: [usersTable.id] }),
}));

export const meetingsRelations = relations(meetingsTable, ({ one, many }) => ({
  workspace: one(workspacesTable, { fields: [meetingsTable.workspaceId], references: [workspacesTable.id] }),
  project: one(projectsTable, { fields: [meetingsTable.projectId], references: [projectsTable.id] }),
  creator: one(usersTable, { fields: [meetingsTable.createdBy], references: [usersTable.id] }),
  participants: many(meetingParticipantsTable),
}));

export const meetingParticipantsRelations = relations(meetingParticipantsTable, ({ one }) => ({
  meeting: one(meetingsTable, { fields: [meetingParticipantsTable.meetingId], references: [meetingsTable.id] }),
  user: one(usersTable, { fields: [meetingParticipantsTable.userId], references: [usersTable.id] }),
}));

export const goalsRelations = relations(goalsTable, ({ one, many }) => ({
  workspace: one(workspacesTable, { fields: [goalsTable.workspaceId], references: [workspacesTable.id] }),
  owner: one(usersTable, { fields: [goalsTable.ownerId], references: [usersTable.id] }),
  parent: one(goalsTable, { fields: [goalsTable.parentId], references: [goalsTable.id] }),
  keyResults: many(goalsTable, { relationName: "key_results" }),
}));

// ─── Financial Module ─────────────────────────────────────────────────────────

// ─── Financial Categories ─────────────────────────────────────────────────────

export const financialCategoriesTable = pgTable("financial_categories", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  color: text("color").notNull().default("#7C5AC2"),
  type: text("type").notNull().default("both"), // 'inflow' | 'outflow' | 'both'
  isDefault: boolean("is_default").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const insertFinancialCategorySchema = createInsertSchema(financialCategoriesTable).omit({ id: true, createdAt: true });
export type InsertFinancialCategory = z.infer<typeof insertFinancialCategorySchema>;
export type FinancialCategory = typeof financialCategoriesTable.$inferSelect;

// ─── Clients ──────────────────────────────────────────────────────────────────

export const clientsTable = pgTable("clients", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  document: text("document"),       // CNPJ ou CPF
  email: text("email"),
  phone: text("phone"),
  photoUrl: text("photo_url"), // cópia local, nunca URL do sistema de origem
  photoVersion: integer("photo_version").notNull().default(0),
  photoSource: text("photo_source"),
  whatsappOptIn: boolean("whatsapp_opt_in").notNull().default(false),
  whatsappOptInAt: timestamp("whatsapp_opt_in_at"),
  status: text("status").notNull().default("active"), // 'active' | 'inactive'
  clientType: text("client_type").notNull().default("normal"), // 'normal' | 'beta_tester' | 'cortesia' | 'interno' | 'teste'
  convertedToNormalAt: timestamp("converted_to_normal_at"),
  notes: text("notes"),
  // Vínculo com Projeto (produto/sistema contratado pelo cliente)
  projectId: uuid("project_id").references(() => projectsTable.id, { onDelete: "set null" }),
  // Responsável comercial pelo cliente
  responsibleUserId: uuid("responsible_user_id").references(() => usersTable.id, { onDelete: "set null" }),
  // Indicação comercial (cliente que indicou este cliente)
  indicadoPorClienteId: uuid("indicado_por_cliente_id").references((): AnyPgColumn => clientsTable.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertClientSchema = createInsertSchema(clientsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertClient = z.infer<typeof insertClientSchema>;
export type Client = typeof clientsTable.$inferSelect;

// ─── Client Contracts ─────────────────────────────────────────────────────────
// Contrato de faturamento de um cliente dentro de um projeto (produto)
// Ex: StrataScratch paga R$2.500/mês pelo LEADGER, todo dia 10

export const clientContractsTable = pgTable("client_contracts", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  clientId: uuid("client_id").notNull().references(() => clientsTable.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").notNull().references(() => projectsTable.id, { onDelete: "cascade" }),

  // Valor e Ciclo de Cobrança
  monthlyAmount: integer("monthly_amount").notNull().default(0), // em centavos
  billingDay: integer("billing_day").notNull().default(1),        // dia do vencimento (1-28)
  billingCycleMonths: integer("billing_cycle_months").notNull().default(1), // 1=mensal, 3=trimestral, 12=anual

  // Duração do Contrato
  contractStartDate: timestamp("contract_start_date"),
  contractEndDate: timestamp("contract_end_date"),

  // Parcelamento (null = recorrente indefinido)
  totalInstallments: integer("total_installments"),
  installmentsPaid: integer("installments_paid").notNull().default(0),

  // Status do contrato
  status: text("status").notNull().default("active"), // 'active' | 'paused' | 'cancelled'
  notes: text("notes"),

  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertClientContractSchema = createInsertSchema(clientContractsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertClientContract = z.infer<typeof insertClientContractSchema>;
export type ClientContract = typeof clientContractsTable.$inferSelect;

// ─── SaaS Modules (catálogo) ──────────────────────────────────────────────────
// Cada módulo do SaaS tem um preço de tabela; o preço negociado por cliente
// fica em sale_modules.

export const saasModulesTable = pgTable("saas_modules", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  defaultPrice: integer("default_price").notNull().default(0), // em centavos
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type SaasModule = typeof saasModulesTable.$inferSelect;

// ─── Team & Employees Module ─────────────────────────────────────────────────

export const teamMembersTable = pgTable("team_members", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").references(() => usersTable.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  email: text("email"),
  phone: text("phone"),
  role: text("role").notNull().default("vendedor"), // 'pos_venda' | 'vendedor' | 'hunter' | 'personnalite' | 'custom'
  roleTitle: text("role_title").notNull().default("Vendedor"),
  baseSalary: integer("base_salary").notNull().default(0), // em centavos (ex: 151800 para R$ 1.518,00)
  commissionType: text("commission_type").notNull().default("first_installment"), // 'first_installment' | 'project_percentage' | 'both' | 'none'
  projectPercentage: integer("project_percentage").notNull().default(0), // basis points (2500 = 25%)
  targetClients: integer("target_clients").notNull().default(4),
  targetBonus: integer("target_bonus").notNull().default(80000), // R$ 800,00 no nível inicial
  careerLevel: integer("career_level").notNull().default(1),
  consecutiveTargetMonths: integer("consecutive_target_months").notNull().default(0),
  pixKey: text("pix_key"),
  status: text("status").notNull().default("active"), // 'active' | 'inactive'
  clientType: text("client_type").notNull().default("normal"), // 'normal' | 'beta_tester' | 'cortesia' | 'interno' | 'teste'
  convertedToNormalAt: timestamp("converted_to_normal_at"),
  notes: text("notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertTeamMemberSchema = createInsertSchema(teamMembersTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertTeamMember = z.infer<typeof insertTeamMemberSchema>;
export type TeamMember = typeof teamMembersTable.$inferSelect;

// ─── Client Sales (Venda / Contrato comercial) ────────────────────────────────
// Uma venda agrupa os itens de cobrança de um cliente:
//   - item 'project'      → entrada/projeto (pontual; parcelas fixas ou marcos)
//   - item 'subscription' → mensalidade SaaS/manutenção (recorrente)

export const clientSalesTable = pgTable("client_sales", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  clientId: uuid("client_id").notNull().references(() => clientsTable.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").references(() => projectsTable.id, { onDelete: "set null" }),
  sellerId: uuid("seller_id").references(() => teamMembersTable.id, { onDelete: "set null" }),
  hunterId: uuid("hunter_id").references(() => teamMembersTable.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  status: text("status").notNull().default("active"), // 'active' | 'paused' | 'cancelled' | 'completed'
  isBillable: boolean("is_billable").notNull().default(true),
  notes: text("notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertClientSaleSchema = createInsertSchema(clientSalesTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertClientSale = z.infer<typeof insertClientSaleSchema>;
export type ClientSale = typeof clientSalesTable.$inferSelect;

export const saleItemsTable = pgTable("sale_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  saleId: uuid("sale_id").notNull().references(() => clientSalesTable.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // 'project' | 'subscription'
  label: text("label").notNull(),

  // Projeto / entrada (kind = 'project')
  totalAmount: integer("total_amount").notNull().default(0), // em centavos
  installmentsCount: integer("installments_count").notNull().default(1),
  firstDueDate: timestamp("first_due_date"),
  paymentMode: text("payment_mode").notNull().default("installments"), // 'installments' | 'milestones'

  // Mensalidade (kind = 'subscription')
  startMode: text("start_mode"), // 'with_entry' | 'after_entry' | 'fixed_date' | 'after_delivery'
  billingDay: integer("billing_day").notNull().default(1),
  startDate: timestamp("start_date"),   // data do 1º vencimento (null enquanto aguarda entrega)
  endDate: timestamp("end_date"),
  fixedAmount: integer("fixed_amount"), // usado quando a mensalidade não tem módulos
  billingSource: text("billing_source").notNull().default("ledger"), // ledger | external (faturas enviadas pelo sistema de origem)
  generatedThrough: text("generated_through"), // 'YYYY-MM' do último mês gerado
  isBillable: boolean("is_billable").notNull().default(true),

  status: text("status").notNull().default("active"), // 'active' | 'awaiting_start' | 'paused' | 'cancelled' | 'completed'
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type SaleItem = typeof saleItemsTable.$inferSelect;

// Módulos contratados em um item de mensalidade, com preço negociado e vigência.
// Trocar de módulo = encerrar a linha antiga (endDate) e abrir outra (startDate).
export const saleModulesTable = pgTable("sale_modules", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  saleItemId: uuid("sale_item_id").notNull().references(() => saleItemsTable.id, { onDelete: "cascade" }),
  moduleId: uuid("module_id").notNull().references(() => saasModulesTable.id, { onDelete: "restrict" }),
  price: integer("price").notNull().default(0), // em centavos
  startDate: timestamp("start_date").notNull().defaultNow(),
  endDate: timestamp("end_date"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type SaleModule = typeof saleModulesTable.$inferSelect;

// ─── Financial Accounts ───────────────────────────────────────────────────────

export const financialAccountsTable = pgTable("financial_accounts", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  type: text("type").notNull().default("checking"), // 'checking' | 'credit_card' | 'investment' | 'cash'
  color: text("color").notNull().default("#7C5AC2"),
  initialBalance: integer("initial_balance").notNull().default(0), // em centavos
  currentBalance: integer("current_balance").notNull().default(0), // em centavos
  isDefault: boolean("is_default").notNull().default(false),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertFinancialAccountSchema = createInsertSchema(financialAccountsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertFinancialAccount = z.infer<typeof insertFinancialAccountSchema>;
export type FinancialAccount = typeof financialAccountsTable.$inferSelect;

// ─── Financial Approval Rules ────────────────────────────────────────────────

export const financialApprovalRulesTable = pgTable("financial_approval_rules", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  maxAutoApprovalAmount: integer("max_auto_approval_amount").notNull().default(50000), // R$ 500,00 em centavos
  ceoThresholdAmount: integer("ceo_threshold_amount").notNull().default(300000), // R$ 3.000,00 em centavos
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type FinancialApprovalRule = typeof financialApprovalRulesTable.$inferSelect;

// ─── Financial Budgets ───────────────────────────────────────────────────────

export const financialBudgetsTable = pgTable("financial_budgets", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  department: text("department").notNull(), // 'tech' | 'marketing' | 'operations' | 'general'
  categoryId: uuid("category_id").references(() => financialCategoriesTable.id, { onDelete: "cascade" }),
  month: integer("month").notNull(), // 1 - 12
  year: integer("year").notNull(),
  amount: integer("amount").notNull(), // teto em centavos
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertFinancialBudgetSchema = createInsertSchema(financialBudgetsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertFinancialBudget = z.infer<typeof insertFinancialBudgetSchema>;
export type FinancialBudget = typeof financialBudgetsTable.$inferSelect;

// ─── Financial Settings ─────────────────────────────────────────────────────

export const financialSettingsTable = pgTable("financial_settings", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  taxRatePercent: integer("tax_rate_percent").notNull().default(600), // 600 = 6.00% (basis points)
  emergencyReserveTarget: integer("emergency_reserve_target").notNull().default(0), // Meta configurável em centavos (0 = não configurada)
  emergencyReserveCurrent: integer("emergency_reserve_current").notNull().default(0), // Valor atualmente guardado na reserva (centavos)
  emergencyReserveAccountId: uuid("emergency_reserve_account_id").references(() => financialAccountsTable.id, { onDelete: "set null" }),
  emergencyReserveConfigured: boolean("emergency_reserve_configured").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type FinancialSettings = typeof financialSettingsTable.$inferSelect;

export const emergencyReserveMovementsTable = pgTable("emergency_reserve_movements", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  accountId: uuid("account_id").references(() => financialAccountsTable.id, { onDelete: "set null" }),
  sourceAccountId: uuid("source_account_id").references(() => financialAccountsTable.id, { onDelete: "set null" }),
  direction: text("direction").notNull(), // 'deposit' | 'withdraw' | 'configure'
  amount: integer("amount").notNull(), // Valor movimentado em centavos (>= 0)
  balanceBefore: integer("balance_before").notNull(), // Saldo da reserva antes (centavos)
  balanceAfter: integer("balance_after").notNull(), // Saldo da reserva depois (centavos)
  movementDate: timestamp("movement_date").notNull().defaultNow(),
  notes: text("notes"),
  actorLabel: text("actor_label"),
  userId: uuid("user_id").references(() => usersTable.id, { onDelete: "set null" }),
  transactionId: uuid("transaction_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type EmergencyReserveMovement = typeof emergencyReserveMovementsTable.$inferSelect;

// ─── Financial Transactions ───────────────────────────────────────────────────

export const transactionTypeEnum = pgEnum("transaction_type", ["inflow", "outflow"]);
export const transactionStatusEnum = pgEnum("transaction_status", ["pending", "paid", "cancelled", "abonado"]);
export const paymentMethodEnum = pgEnum("payment_method", ["pix", "boleto", "credit_card", "bank_transfer", "cash"]);

export const financialTransactionsTable = pgTable("financial_transactions", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),

  // Core fields
  type: transactionTypeEnum("type").notNull(),
  status: transactionStatusEnum("status").notNull().default("pending"),
  description: text("description").notNull(),
  amount: integer("amount").notNull(), // Em centavos (R$ 1.500,00 = 150000)
  notes: text("notes"),               // Anotações internas dos sócios

  // Dates
  dueDate: timestamp("due_date").notNull(),
  paidAt: timestamp("paid_at"),

  // Payment & Bank Account
  paymentMethod: paymentMethodEnum("payment_method"),
  receiptUrl: text("receipt_url"), // URL do comprovante (via upload existente)
  accountId: uuid("account_id").references(() => financialAccountsTable.id, { onDelete: "set null" }),
  paymentNotes: text("payment_notes"), // Observação da baixa ou estorno
  originalAmount: integer("original_amount"), // Valor original antes de baixa parcial (centavos)
  parentTransactionId: uuid("parent_transaction_id"), // Lançamento pai (saldo restante de baixa parcial)
  externalId: text("external_id"), // Referência externa/legada para importação idempotente sem duplicação

  // Cost categorization, Supplier & Partner attribution
  // Nullable: receitas (inflow) NÃO possuem tipo de custo de despesa
  costType: text("cost_type"), // 'direct_cogs' | 'fixed_operating' | 'marketing' | 'partner_withdrawal' | 'tax' | 'investment' | null
  partnerId: uuid("partner_id").references(() => usersTable.id, { onDelete: "set null" }),
  supplierName: text("supplier_name"), // Fornecedor da despesa (ex.: Hostinger, AWS)

  // Governance & Approvals
  approvalStatus: text("approval_status").notNull().default("approved"), // 'not_required' | 'pending_approval' | 'approved' | 'rejected'
  approvedBy: uuid("approved_by").references(() => usersTable.id, { onDelete: "set null" }),
  approvedAt: timestamp("approved_at"),
  rejectionReason: text("rejection_reason"),

  // Reimbursements
  isReimbursement: boolean("is_reimbursement").notNull().default(false),
  reimbursementStatus: text("reimbursement_status"), // 'pending' | 'approved' | 'paid' | 'rejected'

  // Recurring & Installment tracking
  isRecurring: boolean("is_recurring").notNull().default(false),
  recurringInterval: text("recurring_interval"), // 'monthly' | 'quarterly' | 'yearly'
  installmentNumber: integer("installment_number"),  // Ex: 2 (de 5)
  installmentsTotal: integer("installments_total"),  // Ex: 5
  installmentGroupId: text("installment_group_id"),
  pauseBilling: boolean("pause_billing").notNull().default(false), // Pausa envio automático de cobrança via WhatsApp

  // Relations (all optional — allows standalone transactions)
  categoryId: uuid("category_id").references(() => financialCategoriesTable.id, { onDelete: "set null" }),
  clientId: uuid("client_id").references(() => clientsTable.id, { onDelete: "set null" }),
  projectId: uuid("project_id").references(() => projectsTable.id, { onDelete: "set null" }),

  // Origem comercial (venda → item → parcela) e natureza da receita
  saleId: uuid("sale_id").references(() => clientSalesTable.id, { onDelete: "set null" }),
  saleItemId: uuid("sale_item_id").references(() => saleItemsTable.id, { onDelete: "set null" }),
  revenueType: text("revenue_type"),     // 'recurring' | 'one_time' (null = não vinculado a venda)
  referenceMonth: text("reference_month"), // 'YYYY-MM' competência da mensalidade

  // Vínculo com membro de equipe / colaborador
  teamMemberId: uuid("team_member_id").references(() => teamMembersTable.id, { onDelete: "set null" }),

  // Abono de mensalidade (indicação ou cortesia — não é receita, não é inadimplência, fora da régua WhatsApp)
  abonado: boolean("abonado").notNull().default(false),
  indicacaoId: uuid("indicacao_id").references((): AnyPgColumn => indicacoesTable.id, { onDelete: "set null" }),
  motivoAbono: text("motivo_abono"),
  abonadoEm: timestamp("abonado_em"),

  // Natureza contábil (operacional, pró-labore de sócios, ajuste de conciliação ou transferência de reserva)
  entryKind: text("entry_kind").notNull().default("operational"), // 'operational' | 'prolabore' | 'reconciliation_adjustment' | 'reserve_transfer'
  excludeFromDre: boolean("exclude_from_dre").notNull().default(false),
  actorLabel: text("actor_label"),

  // Soft delete (nunca apagar fisicamente lançamentos financeiros)
  deletedAt: timestamp("deleted_at"),
  deletedBy: uuid("deleted_by").references(() => usersTable.id, { onDelete: "set null" }),
  deletionReason: text("deletion_reason"),

  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertFinancialTransactionSchema = createInsertSchema(financialTransactionsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertFinancialTransaction = z.infer<typeof insertFinancialTransactionSchema>;
export type FinancialTransaction = typeof financialTransactionsTable.$inferSelect;

// ─── Indicações de Clientes (Abono de Mensalidade) ───────────────────────────

export const indicacoesTable = pgTable("indicacoes", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  clienteIndicadorId: uuid("cliente_indicador_id").notNull().references(() => clientsTable.id, { onDelete: "cascade" }),
  clienteIndicadoId: uuid("cliente_indicado_id").notNull().references(() => clientsTable.id, { onDelete: "cascade" }),
  vendaIndicadoId: uuid("venda_indicado_id").references(() => clientSalesTable.id, { onDelete: "set null" }),
  // 'aguardando_primeiro_pagamento' | 'abono_gerado' | 'abono_aplicado' | 'cancelada'
  status: text("status").notNull().default("aguardando_primeiro_pagamento"),
  valorAbonoCentavos: integer("valor_abono_centavos"),
  lancamentoPrimeiroPagamentoId: uuid("lancamento_primeiro_pagamento_id").references(() => financialTransactionsTable.id, { onDelete: "set null" }),
  lancamentoAbonadoId: uuid("lancamento_abonado_id").references(() => financialTransactionsTable.id, { onDelete: "set null" }),
  primeiroPagamentoEm: timestamp("primeiro_pagamento_em"),
  abonoAplicadoEm: timestamp("abono_aplicado_em"),
  motivoCancelamento: text("motivo_cancelamento"),
  observacoes: text("observacoes"),
  createdBy: uuid("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertIndicacaoSchema = createInsertSchema(indicacoesTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertIndicacao = z.infer<typeof insertIndicacaoSchema>;
export type Indicacao = typeof indicacoesTable.$inferSelect;

// ─── Team Commissions & Target Bonuses ───────────────────────────────────────

export const teamCommissionsTable = pgTable("team_commissions", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  memberId: uuid("member_id").notNull().references(() => teamMembersTable.id, { onDelete: "cascade" }),
  saleId: uuid("sale_id").references(() => clientSalesTable.id, { onDelete: "set null" }),
  saleItemId: uuid("sale_item_id").references(() => saleItemsTable.id, { onDelete: "set null" }),
  clientId: uuid("client_id").references(() => clientsTable.id, { onDelete: "set null" }),
  projectId: uuid("project_id").references(() => projectsTable.id, { onDelete: "set null" }),
  type: text("type").notNull(), // 'first_installment' | 'project_percentage' | 'target_bonus' | 'base_salary'
  referenceMonth: text("reference_month").notNull(), // 'YYYY-MM'
  amount: integer("amount").notNull().default(0), // em centavos
  status: text("status").notNull().default("pending"), // 'pending' | 'approved' | 'paid' | 'cancelled'
  transactionId: uuid("transaction_id").references(() => financialTransactionsTable.id, { onDelete: "set null" }),
  paidAt: timestamp("paid_at"),
  notes: text("notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertTeamCommissionSchema = createInsertSchema(teamCommissionsTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertTeamCommission = z.infer<typeof insertTeamCommissionSchema>;
export type TeamCommission = typeof teamCommissionsTable.$inferSelect;

// ─── Financial Audit Logs ───────────────────────────────────────────────────

export const financialAuditLogsTable = pgTable("financial_audit_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  transactionId: uuid("transaction_id").references(() => financialTransactionsTable.id, { onDelete: "set null" }),
  userId: uuid("user_id").references(() => usersTable.id, { onDelete: "set null" }),
  actorType: text("actor_type").notNull().default("ui"), // 'ui' | 'mcp' | 'webhook' | 'system'
  actorLabel: text("actor_label"), // ex.: 'muse' | 'tarcisio' | 'lucas'
  toolName: text("tool_name"), // ferramenta MCP ou rota REST
  entityType: text("entity_type").notNull().default("transaction"),
  entityId: uuid("entity_id"),
  action: text("action").notNull(), // 'created' | 'updated' | 'settled' | 'reverted' | 'approved' | 'rejected' | 'deleted' | 'restored' | ...
  details: text("details"), // JSON com diff ou descrição (legado/compatibilidade)
  paramsJson: jsonb("params_json").$type<Record<string, unknown> | null>(),
  beforeJson: jsonb("before_json").$type<Record<string, unknown> | null>(),
  afterJson: jsonb("after_json").$type<Record<string, unknown> | null>(),
  idempotencyKey: text("idempotency_key"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type FinancialAuditLog = typeof financialAuditLogsTable.$inferSelect;

// ─── Strategic Goals & Product Pricing Plan (6M) ─────────────────────────────

export const financialStrategicPlansTable = pgTable("financial_strategic_plans", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }).unique(),
  version: integer("version").notNull().default(2),
  pricing: jsonb("pricing").$type<Record<string, number>>().notNull(),
  months: jsonb("months").$type<Array<Record<string, unknown>>>().notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type FinancialStrategicPlan = typeof financialStrategicPlansTable.$inferSelect;

// ─── MCP API Keys & Idempotency ──────────────────────────────────────────────

export const mcpApiKeysTable = pgTable("mcp_api_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  actorLabel: text("actor_label").notNull().default("muse"),
  userId: uuid("user_id").references(() => usersTable.id, { onDelete: "set null" }),
  keyPrefix: text("key_prefix").notNull(),
  keyHash: text("key_hash").notNull().unique(),
  scopes: jsonb("scopes").$type<string[]>().notNull().default(["financeiro:ler"]),
  isActive: boolean("is_active").notNull().default(true),
  lastUsedAt: timestamp("last_used_at"),
  expiresAt: timestamp("expires_at"),
  createdBy: uuid("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  revokedAt: timestamp("revoked_at"),
});

export type McpApiKey = typeof mcpApiKeysTable.$inferSelect;

export const mcpIdempotencyKeysTable = pgTable("mcp_idempotency_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  toolName: text("tool_name").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestHash: text("request_hash").notNull(),
  responseJson: jsonb("response_json").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("mcp_idempotency_ws_tool_key_uq").on(table.workspaceId, table.toolName, table.idempotencyKey),
]);

export type McpIdempotencyKey = typeof mcpIdempotencyKeysTable.$inferSelect;

// Auditoria unificada de TODAS as chamadas MCP (todos os 10 módulos do sistema)
export const mcpAuditLogsTable = pgTable("mcp_audit_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  keyId: text("key_id").notNull(),
  actorLabel: text("actor_label").notNull().default("muse"),
  userId: uuid("user_id").references(() => usersTable.id, { onDelete: "set null" }),
  module: text("module").notNull().default("sistema"),
  toolName: text("tool_name").notNull(),
  riskTier: text("risk_tier").notNull().default("read"), // 'read' | 'tier1_direct' | 'tier2_confirmed'
  confirmed: boolean("confirmed").notNull().default(false),
  dryRun: boolean("dry_run").notNull().default(false),
  status: text("status").notNull().default("ok"), // 'ok' | 'error' | 'denied'
  errorCode: text("error_code"),
  durationMs: integer("duration_ms").notNull().default(0),
  idempotencyKey: text("idempotency_key"),
  paramsJson: jsonb("params_json").$type<Record<string, unknown> | null>(),
  resultSummaryJson: jsonb("result_summary_json").$type<Record<string, unknown> | null>(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export type McpAuditLog = typeof mcpAuditLogsTable.$inferSelect;

// IDs externos são separados dos UUIDs internos. Mantemos o vínculo mesmo se
// alguém apagar o registro interno, para rejeitar recriação acidental em retries.
export const inboundWebhookEntitiesTable = pgTable("inbound_webhook_entities", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  kind: text("kind").notNull(), // client | base | invoice
  externalId: text("external_id").notNull(),
  internalId: uuid("internal_id").notNull(),
  parentExternalId: text("parent_external_id"),
  version: integer("version").notNull(),
  payloadHash: text("payload_hash").notNull(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("inbound_webhook_entity_identity_uq").on(table.workspaceId, table.source, table.kind, table.externalId),
]);

export const inboundWebhookEventsTable = pgTable("inbound_webhook_events", {
  id: serial("id").primaryKey(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  eventId: text("event_id").notNull(),
  eventType: text("event_type").notNull(),
  payloadHash: text("payload_hash").notNull(),
  result: jsonb("result").$type<Record<string, unknown>>().notNull(),
  processedAt: timestamp("processed_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("inbound_webhook_event_identity_uq").on(table.workspaceId, table.source, table.eventId),
]);

// ─── WhatsApp ─────────────────────────────────────────────────────────────────
// Credentials and Signal keys are encrypted by the API before they reach these
// tables. A separate key supplied at deployment time is required to connect.
export const whatsappConnectionsTable = pgTable("whatsapp_connections", {
  workspaceId: uuid("workspace_id").primaryKey().references(() => workspacesTable.id, { onDelete: "cascade" }),
  credsCiphertext: text("creds_ciphertext"),
  sessionState: text("session_state").notNull().default("desconectado"), // 'conectado' | 'desconectado' | 'aguardando_qr' | 'sessao_expirada' | 'restrito' | 'banido'
  connectedPhone: text("connected_phone"),
  connectedAt: timestamp("connected_at"),
  disconnectedAt: timestamp("disconnected_at"),
  disconnectReason: text("disconnect_reason"),
  disconnectCode: text("disconnect_code"),
  lastActivityAt: timestamp("last_activity_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const whatsappAuthKeysTable = pgTable("whatsapp_auth_keys", {
  id: serial("id").primaryKey(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  keyType: text("key_type").notNull(),
  keyId: text("key_id").notNull(),
  valueCiphertext: text("value_ciphertext").notNull(),
}, (table) => [
  uniqueIndex("whatsapp_auth_keys_workspace_type_id_uq").on(table.workspaceId, table.keyType, table.keyId),
]);

export const whatsappSettingsTable = pgTable("whatsapp_settings", {
  workspaceId: uuid("workspace_id").primaryKey().references(() => workspacesTable.id, { onDelete: "cascade" }),
  autoBillingEnabled: boolean("auto_billing_enabled").notNull().default(false),
  daysBeforeDue: integer("days_before_due").notNull().default(3),
  sendOnDueDate: boolean("send_on_due_date").notNull().default(true),
  daysAfterDue: integer("days_after_due").notNull().default(3),
  dailySendHour: integer("daily_send_hour").notNull().default(10),
  sendOnWeekends: boolean("send_on_weekends").notNull().default(true),
  consolidateSameDayBilling: boolean("consolidate_same_day_billing").notNull().default(true),
  pixKey: text("pix_key"),
  // Legacy comma-separated list. Superseded by whatsapp_contacts; kept so that
  // existing workspaces keep working until their numbers are migrated.
  internalAlertPhone: text("internal_alert_phone"),
  withdrawalAlertsEnabled: boolean("withdrawal_alerts_enabled").notNull().default(false),
  expenseAlertsEnabled: boolean("expense_alerts_enabled").notNull().default(true),
  movementAlertsEnabled: boolean("movement_alerts_enabled").notNull().default(true),
  clientMessagePushEnabled: boolean("client_message_push_enabled").notNull().default(true),
  vapidPublicKey: text("vapid_public_key"),
  vapidPrivateKey: text("vapid_private_key"),
  // Pix delivery
  pixKeyType: text("pix_key_type").notNull().default("auto"), // 'auto' | 'cpf' | 'cnpj' | 'phone' | 'email' | 'random'
  pixMerchantName: text("pix_merchant_name"),
  pixMerchantCity: text("pix_merchant_city"),
  pixDeliveryMode: text("pix_delivery_mode").notNull().default("native"), // 'text' | 'native'
  // Assistant persona and message behaviour
  assistantName: text("assistant_name").notNull().default("Nexus"),
  companyName: text("company_name").notNull().default("Teltech"),
  receiptEnabled: boolean("receipt_enabled").notNull().default(true),
  confirmBeforeClientMessage: boolean("confirm_before_client_message").notNull().default(true),
  paymentAlertsEnabled: boolean("payment_alerts_enabled").notNull().default(false),
  optOutHintEnabled: boolean("opt_out_hint_enabled").notNull().default(true),
  dailyMessageLimit: integer("daily_message_limit").notNull().default(100),
  // Custom message bodies keyed by template kind. Missing key = built-in default.
  templates: jsonb("templates").$type<Record<string, string>>().notNull().default({}),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Internal recipients (partners, finance team). A phone number belongs to a
// person so messages can greet and refer to them by name.
export const whatsappContactsTable = pgTable("whatsapp_contacts", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").references(() => usersTable.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  nickname: text("nickname"),
  roleLabel: text("role_label"),
  phone: text("phone").notNull(),
  active: boolean("active").notNull().default(true),
  notifyWithdrawals: boolean("notify_withdrawals").notNull().default(true),
  notifyPayments: boolean("notify_payments").notNull().default(false),
  notifyExpenses: boolean("notify_expenses").notNull().default(true),
  notifyMovements: boolean("notify_movements").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("whatsapp_contacts_workspace_phone_uq").on(table.workspaceId, table.phone),
]);

export type WhatsappContact = typeof whatsappContactsTable.$inferSelect;
export type WhatsappSettings = typeof whatsappSettingsTable.$inferSelect;

export const pushSubscriptionsTable = pgTable("push_subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  userId: uuid("user_id").references(() => usersTable.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type PushSubscriptionRow = typeof pushSubscriptionsTable.$inferSelect;

// ─── Demo Leads & Multi-Product Cadence Engine ────────────────────────────────

export const demoLeadsTable = pgTable("demo_leads", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").references(() => projectsTable.id, { onDelete: "set null" }),
  source: text("source").notNull(),
  sourceLabel: text("source_label").notNull().default("Sistema"),
  externalId: text("external_id").notNull(),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  email: text("email"),
  accessCount: integer("access_count").notNull().default(1),
  firstAccessAt: timestamp("first_access_at").notNull().defaultNow(),
  lastAccessAt: timestamp("last_access_at").notNull().defaultNow(),
  // 'active_cadence' | 'replied' | 'paused' | 'converted' | 'opted_out' | 'completed' | 'discarded'
  status: text("status").notNull().default("active_cadence"),
  pauseReason: text("pause_reason"),
  currentStep: integer("current_step").notNull().default(0),
  nextStepOrder: integer("next_step_order"),
  nextStepAt: timestamp("next_step_at"),
  sentCount: integer("sent_count").notNull().default(0),
  lastSentAt: timestamp("last_sent_at"),
  repliedAt: timestamp("replied_at"),
  lastReaccessSentAt: timestamp("last_reaccess_sent_at"),
  convertedClientId: uuid("converted_client_id").references(() => clientsTable.id, { onDelete: "set null" }),
  notes: text("notes"),
  version: integer("version").notNull().default(1),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("demo_leads_workspace_source_external_uq").on(table.workspaceId, table.source, table.externalId),
]);

export type DemoLead = typeof demoLeadsTable.$inferSelect;
export type InsertDemoLead = typeof demoLeadsTable.$inferInsert;

export const leadCadenceStepsTable = pgTable("lead_cadence_steps", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  productLabel: text("product_label").notNull().default("PDV Lojista"),
  stepKind: text("step_kind").notNull().default("sequence"), // 'sequence' | 'reaccess'
  stepOrder: integer("step_order").notNull(),
  title: text("title").notNull(),
  delayMinutes: integer("delay_minutes").notNull().default(2),
  respectBusinessHours: boolean("respect_business_hours").notNull().default(true),
  businessStartHour: integer("business_start_hour").notNull().default(9),
  businessEndHour: integer("business_end_hour").notNull().default(20),
  bodyTemplate: text("body_template").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("lead_cadence_steps_workspace_source_kind_order_uq").on(
    table.workspaceId,
    table.source,
    table.stepKind,
    table.stepOrder,
  ),
]);

export type LeadCadenceStep = typeof leadCadenceStepsTable.$inferSelect;
export type InsertLeadCadenceStep = typeof leadCadenceStepsTable.$inferInsert;

export const whatsappMessagesTable = pgTable("whatsapp_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  transactionId: uuid("transaction_id").references(() => financialTransactionsTable.id, { onDelete: "set null" }),
  relatedTransactionIds: jsonb("related_transaction_ids").$type<string[] | null>(),
  clientId: uuid("client_id").references(() => clientsTable.id, { onDelete: "set null" }),
  demoLeadId: uuid("demo_lead_id").references(() => demoLeadsTable.id, { onDelete: "set null" }),
  cadenceStep: integer("cadence_step"),
  dedupeKey: text("dedupe_key").notNull().unique(),
  billingDedupeKey: text("billing_dedupe_key"),
  kind: text("kind").notNull(),
  templateModel: text("template_model"),
  channel: text("channel").notNull().default("whatsapp"),
  origin: text("origin"), // 'regua_automatica' | 'manual_ui' | 'mcp'
  recipient: text("recipient").notNull(),
  senderPhone: text("sender_phone"),
  senderName: text("sender_name"),
  direction: text("direction").notNull().default("outbound"), // 'outbound' | 'inbound'
  body: text("body").notNull(),
  status: text("status").notNull().default("queued"), // 'queued' | 'retry' | 'processing' | 'sent' | 'delivered' | 'read' | 'failed' | 'cancelled' | 'not_sent' | 'skipped' | 'received'
  blockReason: text("block_reason"), // 'regua_pausada' | 'cliente_sem_autorizacao' | 'cliente_inativo' | 'lancamento_liquidado' | 'lancamento_abonado' | 'duplicada_barrada' | 'whatsapp_desconectado'
  isRead: boolean("is_read").notNull().default(false),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(5),
  nextAttemptAt: timestamp("next_attempt_at").notNull().defaultNow(),
  sentAt: timestamp("sent_at"),
  deliveredAt: timestamp("delivered_at"),
  readAt: timestamp("read_at"),
  failedAt: timestamp("failed_at"),
  cancelledAt: timestamp("cancelled_at"),
  waMessageId: text("wa_message_id"),
  providerErrorCode: text("provider_error_code"),
  providerErrorMessage: text("provider_error_message"),
  lastError: text("last_error"),
  // Media support: image, audio, video, document/pdf
  mediaType: text("media_type"), // 'image' | 'audio' | 'video' | 'document'
  mediaUrl: text("media_url"),
  mediaMimeType: text("media_mime_type"),
  mediaFilename: text("media_filename"),
  mediaSize: integer("media_size"),
  mediaDuration: integer("media_duration"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const insertWhatsappMessageSchema = createInsertSchema(whatsappMessagesTable).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertWhatsappMessage = z.infer<typeof insertWhatsappMessageSchema>;
export type WhatsappMessage = typeof whatsappMessagesTable.$inferSelect;

// ─── System Migrations & Runtime Webhook Configs ─────────────────────────────
// Declared in Drizzle schema so `drizzle-kit push --force` never drops them on deploy.

export const systemMigrationsTable = pgTable("system_migrations", {
  id: text("id").primaryKey(),
  executedAt: timestamp("executed_at").notNull().defaultNow(),
});

export const inboundWebhookConfigsTable = pgTable("inbound_webhook_configs", {
  source: varchar("source", { length: 60 }).primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  secretEncrypted: text("secret_encrypted").notNull(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspacesTable.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").notNull().references(() => projectsTable.id, { onDelete: "cascade" }),
  accountId: uuid("account_id").references(() => financialAccountsTable.id, { onDelete: "set null" }),
  photoAllowedHosts: jsonb("photo_allowed_hosts"),
  enabled: boolean("enabled").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ─── Financial Relations ──────────────────────────────────────────────────────

export const financialAccountsRelations = relations(financialAccountsTable, ({ one, many }) => ({
  workspace: one(workspacesTable, { fields: [financialAccountsTable.workspaceId], references: [workspacesTable.id] }),
  transactions: many(financialTransactionsTable),
}));

export const financialCategoriesRelations = relations(financialCategoriesTable, ({ one, many }) => ({
  workspace: one(workspacesTable, { fields: [financialCategoriesTable.workspaceId], references: [workspacesTable.id] }),
  transactions: many(financialTransactionsTable),
  budgets: many(financialBudgetsTable),
}));

export const clientsRelations = relations(clientsTable, ({ one, many }) => ({
  workspace: one(workspacesTable, { fields: [clientsTable.workspaceId], references: [workspacesTable.id] }),
  project: one(projectsTable, { fields: [clientsTable.projectId], references: [projectsTable.id] }),
  indicadoPor: one(clientsTable, { fields: [clientsTable.indicadoPorClienteId], references: [clientsTable.id], relationName: "client_referrer" }),
  clientesIndicados: many(clientsTable, { relationName: "client_referrer" }),
  indicacoesFeitas: many(indicacoesTable, { relationName: "indicacoes_indicador" }),
  indicacoesRecebidas: many(indicacoesTable, { relationName: "indicacoes_indicado" }),
  transactions: many(financialTransactionsTable),
  contracts: many(clientContractsTable),
  tasks: many(tasksTable),
}));

export const indicacoesRelations = relations(indicacoesTable, ({ one }) => ({
  workspace: one(workspacesTable, { fields: [indicacoesTable.workspaceId], references: [workspacesTable.id] }),
  indicador: one(clientsTable, { fields: [indicacoesTable.clienteIndicadorId], references: [clientsTable.id], relationName: "indicacoes_indicador" }),
  indicado: one(clientsTable, { fields: [indicacoesTable.clienteIndicadoId], references: [clientsTable.id], relationName: "indicacoes_indicado" }),
  vendaIndicado: one(clientSalesTable, { fields: [indicacoesTable.vendaIndicadoId], references: [clientSalesTable.id] }),
  lancamentoPrimeiroPagamento: one(financialTransactionsTable, { fields: [indicacoesTable.lancamentoPrimeiroPagamentoId], references: [financialTransactionsTable.id], relationName: "indicacao_primeiro_pagamento" }),
  lancamentoAbonado: one(financialTransactionsTable, { fields: [indicacoesTable.lancamentoAbonadoId], references: [financialTransactionsTable.id], relationName: "indicacao_lancamento_abonado" }),
  criadoPor: one(usersTable, { fields: [indicacoesTable.createdBy], references: [usersTable.id] }),
}));

export const clientContractsRelations = relations(clientContractsTable, ({ one }) => ({
  workspace: one(workspacesTable, { fields: [clientContractsTable.workspaceId], references: [workspacesTable.id] }),
  client: one(clientsTable, { fields: [clientContractsTable.clientId], references: [clientsTable.id] }),
  project: one(projectsTable, { fields: [clientContractsTable.projectId], references: [projectsTable.id] }),
}));

export const financialTransactionsRelations = relations(financialTransactionsTable, ({ one, many }) => ({
  workspace: one(workspacesTable, { fields: [financialTransactionsTable.workspaceId], references: [workspacesTable.id] }),
  category: one(financialCategoriesTable, { fields: [financialTransactionsTable.categoryId], references: [financialCategoriesTable.id] }),
  client: one(clientsTable, { fields: [financialTransactionsTable.clientId], references: [clientsTable.id] }),
  project: one(projectsTable, { fields: [financialTransactionsTable.projectId], references: [projectsTable.id] }),
  account: one(financialAccountsTable, { fields: [financialTransactionsTable.accountId], references: [financialAccountsTable.id] }),
  partner: one(usersTable, { fields: [financialTransactionsTable.partnerId], references: [usersTable.id] }),
  approver: one(usersTable, { fields: [financialTransactionsTable.approvedBy], references: [usersTable.id] }),
  teamMember: one(teamMembersTable, { fields: [financialTransactionsTable.teamMemberId], references: [teamMembersTable.id] }),
  auditLogs: many(financialAuditLogsTable),
}));

export const financialAuditLogsRelations = relations(financialAuditLogsTable, ({ one }) => ({
  transaction: one(financialTransactionsTable, { fields: [financialAuditLogsTable.transactionId], references: [financialTransactionsTable.id] }),
  user: one(usersTable, { fields: [financialAuditLogsTable.userId], references: [usersTable.id] }),
}));

export const clientSalesRelations = relations(clientSalesTable, ({ one, many }) => ({
  workspace: one(workspacesTable, { fields: [clientSalesTable.workspaceId], references: [workspacesTable.id] }),
  client: one(clientsTable, { fields: [clientSalesTable.clientId], references: [clientsTable.id] }),
  project: one(projectsTable, { fields: [clientSalesTable.projectId], references: [projectsTable.id] }),
  seller: one(teamMembersTable, { fields: [clientSalesTable.sellerId], references: [teamMembersTable.id] }),
  hunter: one(teamMembersTable, { fields: [clientSalesTable.hunterId], references: [teamMembersTable.id] }),
  items: many(saleItemsTable),
  transactions: many(financialTransactionsTable),
}));

export const teamMembersRelations = relations(teamMembersTable, ({ one, many }) => ({
  workspace: one(workspacesTable, { fields: [teamMembersTable.workspaceId], references: [workspacesTable.id] }),
  user: one(usersTable, { fields: [teamMembersTable.userId], references: [usersTable.id] }),
  commissions: many(teamCommissionsTable),
  salesAsSeller: many(clientSalesTable, { relationName: "sales_as_seller" }),
  salesAsHunter: many(clientSalesTable, { relationName: "sales_as_hunter" }),
  transactions: many(financialTransactionsTable),
}));

export const teamCommissionsRelations = relations(teamCommissionsTable, ({ one }) => ({
  workspace: one(workspacesTable, { fields: [teamCommissionsTable.workspaceId], references: [workspacesTable.id] }),
  member: one(teamMembersTable, { fields: [teamCommissionsTable.memberId], references: [teamMembersTable.id] }),
  sale: one(clientSalesTable, { fields: [teamCommissionsTable.saleId], references: [clientSalesTable.id] }),
  client: one(clientsTable, { fields: [teamCommissionsTable.clientId], references: [clientsTable.id] }),
  project: one(projectsTable, { fields: [teamCommissionsTable.projectId], references: [projectsTable.id] }),
  transaction: one(financialTransactionsTable, { fields: [teamCommissionsTable.transactionId], references: [financialTransactionsTable.id] }),
}));

