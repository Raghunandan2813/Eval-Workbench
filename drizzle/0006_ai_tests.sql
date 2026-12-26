CREATE TABLE "ai_questions" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"question" text NOT NULL,
	"answer" text NOT NULL,
	"run_code" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_questions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "ai_tries" (
	"id" text PRIMARY KEY NOT NULL,
	"question_id" text NOT NULL,
	"owner_id" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"effort" text NOT NULL,
	"status" text NOT NULL,
	"verdict" text,
	"checked_by" text,
	"final_answer" text,
	"reply" text,
	"code_runs" integer,
	"note" text,
	"tokens_in" integer,
	"tokens_out" integer,
	"cost_micros" integer DEFAULT 0 NOT NULL,
	"cost_known" boolean DEFAULT true NOT NULL,
	"latency_ms" integer,
	"started_at" timestamp with time zone,
	"due" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_tries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_tries" ADD CONSTRAINT "ai_tries_question_id_ai_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."ai_questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_question_history" ON "ai_questions" USING btree ("owner_id","created_at","id");--> statement-breakpoint
CREATE INDEX "ai_question_tries" ON "ai_tries" USING btree ("question_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_try_queue" ON "ai_tries" USING btree ("created_at","id") WHERE "ai_tries"."status" in ('queued', 'running');