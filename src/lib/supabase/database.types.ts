
export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export type Database = {
  
  "intel": {
          Tables: {
            "agent_runs": {
                  Row: {
                    "agent": string,"cost_usd": number,"error": string | null,"finished_at": string | null,"id": string,"run_id": string | null,"started_at": string,"status": string,"summary": NonNullable<Json>,"topic_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "agent": string,"cost_usd"?: number,"error"?: string | null,"finished_at"?: string | null,"id"?: string,"run_id"?: string | null,"started_at"?: string,"status"?: string,"summary"?: NonNullable<Json>,"topic_id"?: string | null
                  }
                  Update: {
                    "agent"?: string,"cost_usd"?: number,"error"?: string | null,"finished_at"?: string | null,"id"?: string,"run_id"?: string | null,"started_at"?: string,"status"?: string,"summary"?: NonNullable<Json>,"topic_id"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"agents": {
                  Row: {
                    "category": string,"config": NonNullable<Json>,"description": string,"enabled": boolean,"interval_minutes": number,"key": string,"last_error": string | null,"last_run_at": string | null,"last_status": string | null,"name": string,"next_run_at": string | null,"paid": boolean,"paused": boolean,"sort": number,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "category"?: string,"config"?: NonNullable<Json>,"description"?: string,"enabled"?: boolean,"interval_minutes"?: number,"key": string,"last_error"?: string | null,"last_run_at"?: string | null,"last_status"?: string | null,"name": string,"next_run_at"?: string | null,"paid"?: boolean,"paused"?: boolean,"sort"?: number,"updated_at"?: string
                  }
                  Update: {
                    "category"?: string,"config"?: NonNullable<Json>,"description"?: string,"enabled"?: boolean,"interval_minutes"?: number,"key"?: string,"last_error"?: string | null,"last_run_at"?: string | null,"last_status"?: string | null,"name"?: string,"next_run_at"?: string | null,"paid"?: boolean,"paused"?: boolean,"sort"?: number,"updated_at"?: string
                  }
                  Relationships: [
                    
                  ]
                },"api_keys": {
                  Row: {
                    "created_at": string,"created_via": string,"expires_at": string | null,"id": string,"key_hash": string,"last_used_at": string | null,"name": string,"prefix": string,"revoked_at": string | null,"scopes": (string)[],"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"created_via"?: string,"expires_at"?: string | null,"id"?: string,"key_hash": string,"last_used_at"?: string | null,"name": string,"prefix": string,"revoked_at"?: string | null,"scopes"?: (string)[],"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"created_via"?: string,"expires_at"?: string | null,"id"?: string,"key_hash"?: string,"last_used_at"?: string | null,"name"?: string,"prefix"?: string,"revoked_at"?: string | null,"scopes"?: (string)[],"user_id"?: string
                  }
                  Relationships: [
                    
                  ]
                },"audit_log": {
                  Row: {
                    "action": string,"actor_user_id": string | null,"created_at": string,"detail": NonNullable<Json>,"id": number,"target": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "action": string,"actor_user_id"?: string | null,"created_at"?: string,"detail"?: NonNullable<Json>,"id"?: never,"target"?: string | null
                  }
                  Update: {
                    "action"?: string,"actor_user_id"?: string | null,"created_at"?: string,"detail"?: NonNullable<Json>,"id"?: never,"target"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"content_drafts": {
                  Row: {
                    "content": NonNullable<Json>,"created_at": string,"id": string,"kind": string,"platform": string | null,"session_id": string | null,"source": NonNullable<Json>,"status": string,"title": string,"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "content"?: NonNullable<Json>,"created_at"?: string,"id"?: string,"kind": string,"platform"?: string | null,"session_id"?: string | null,"source"?: NonNullable<Json>,"status"?: string,"title"?: string,"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "content"?: NonNullable<Json>,"created_at"?: string,"id"?: string,"kind"?: string,"platform"?: string | null,"session_id"?: string | null,"source"?: NonNullable<Json>,"status"?: string,"title"?: string,"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "content_drafts_session_id_fkey"
      columns: ["session_id"]
isOneToOne: false
      referencedRelation: "research_sessions"
      referencedColumns: ["id"]
    }
                  ]
                },"creator_baselines": {
                  Row: {
                    "computed_at": string,"creator_id": string,"id": string,"mad_log_views": number | null,"median_engagement": number | null,"median_engagement_rate": number | null,"median_likes": number | null,"median_views": number | null,"method": NonNullable<Json>,"p25_views": number | null,"p75_views": number | null,"posts_per_week": number | null,"provider_call_id": string | null,"reliability": string,"sample": NonNullable<Json>,"sample_post_ids": (string)[],"sample_size": number,"window_days": number
                  }
                  ComputedFields: never
                  Insert: {
                    "computed_at"?: string,"creator_id": string,"id"?: string,"mad_log_views"?: number | null,"median_engagement"?: number | null,"median_engagement_rate"?: number | null,"median_likes"?: number | null,"median_views"?: number | null,"method"?: NonNullable<Json>,"p25_views"?: number | null,"p75_views"?: number | null,"posts_per_week"?: number | null,"provider_call_id"?: string | null,"reliability": string,"sample"?: NonNullable<Json>,"sample_post_ids"?: (string)[],"sample_size": number,"window_days": number
                  }
                  Update: {
                    "computed_at"?: string,"creator_id"?: string,"id"?: string,"mad_log_views"?: number | null,"median_engagement"?: number | null,"median_engagement_rate"?: number | null,"median_likes"?: number | null,"median_views"?: number | null,"method"?: NonNullable<Json>,"p25_views"?: number | null,"p75_views"?: number | null,"posts_per_week"?: number | null,"provider_call_id"?: string | null,"reliability"?: string,"sample"?: NonNullable<Json>,"sample_post_ids"?: (string)[],"sample_size"?: number,"window_days"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "creator_baselines_creator_id_fkey"
      columns: ["creator_id"]
isOneToOne: false
      referencedRelation: "creators"
      referencedColumns: ["id"]
    }
                  ]
                },"creator_reports": {
                  Row: {
                    "completed_at": string | null,"cost_usd": number,"created_at": string,"creator_id": string | null,"error": string | null,"handle": string,"id": string,"report": Json | null,"requested_by": string | null,"requested_via": string,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "completed_at"?: string | null,"cost_usd"?: number,"created_at"?: string,"creator_id"?: string | null,"error"?: string | null,"handle": string,"id"?: string,"report"?: Json | null,"requested_by"?: string | null,"requested_via"?: string,"status"?: string
                  }
                  Update: {
                    "completed_at"?: string | null,"cost_usd"?: number,"created_at"?: string,"creator_id"?: string | null,"error"?: string | null,"handle"?: string,"id"?: string,"report"?: Json | null,"requested_by"?: string | null,"requested_via"?: string,"status"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "creator_reports_creator_id_fkey"
      columns: ["creator_id"]
isOneToOne: false
      referencedRelation: "creators"
      referencedColumns: ["id"]
    }
                  ]
                },"creator_snapshots": {
                  Row: {
                    "creator_id": string,"followers": number | null,"following": number | null,"id": number,"observed_at": string,"provider_call_id": string | null,"source": string
                  }
                  ComputedFields: never
                  Insert: {
                    "creator_id": string,"followers"?: number | null,"following"?: number | null,"id"?: never,"observed_at"?: string,"provider_call_id"?: string | null,"source"?: string
                  }
                  Update: {
                    "creator_id"?: string,"followers"?: number | null,"following"?: number | null,"id"?: never,"observed_at"?: string,"provider_call_id"?: string | null,"source"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "creator_snapshots_creator_id_fkey"
      columns: ["creator_id"]
isOneToOne: false
      referencedRelation: "creators"
      referencedColumns: ["id"]
    }
                  ]
                },"creators": {
                  Row: {
                    "baseline_checked_at": string | null,"bio": string | null,"created_at": string,"discovered_via": string,"display_name": string | null,"first_seen_at": string,"followers": number | null,"followers_observed_at": string | null,"following": number | null,"grade": Json | null,"grade_updated_at": string | null,"handle": string,"handle_lower": string | null,"id": string,"is_public": boolean,"last_seen_at": string,"latest_baseline_id": string | null,"outlier_post_count": number,"platform": string,"platform_user_id": string | null,"post_count": number,"profile_observed_at": string | null,"qualified_post_count": number,"status": string,"status_reason": string | null,"updated_at": string,"verified_type": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "baseline_checked_at"?: string | null,"bio"?: string | null,"created_at"?: string,"discovered_via"?: string,"display_name"?: string | null,"first_seen_at"?: string,"followers"?: number | null,"followers_observed_at"?: string | null,"following"?: number | null,"grade"?: Json | null,"grade_updated_at"?: string | null,"handle": string,"handle_lower"?: never,"id"?: string,"is_public"?: boolean,"last_seen_at"?: string,"latest_baseline_id"?: string | null,"outlier_post_count"?: number,"platform"?: string,"platform_user_id"?: string | null,"post_count"?: number,"profile_observed_at"?: string | null,"qualified_post_count"?: number,"status"?: string,"status_reason"?: string | null,"updated_at"?: string,"verified_type"?: string | null
                  }
                  Update: {
                    "baseline_checked_at"?: string | null,"bio"?: string | null,"created_at"?: string,"discovered_via"?: string,"display_name"?: string | null,"first_seen_at"?: string,"followers"?: number | null,"followers_observed_at"?: string | null,"following"?: number | null,"grade"?: Json | null,"grade_updated_at"?: string | null,"handle"?: string,"handle_lower"?: never,"id"?: string,"is_public"?: boolean,"last_seen_at"?: string,"latest_baseline_id"?: string | null,"outlier_post_count"?: number,"platform"?: string,"platform_user_id"?: string | null,"post_count"?: number,"profile_observed_at"?: string | null,"qualified_post_count"?: number,"status"?: string,"status_reason"?: string | null,"updated_at"?: string,"verified_type"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"daily_briefs": {
                  Row: {
                    "brief_date": string,"content": NonNullable<Json>,"created_at": string,"finding_ids": (string)[],"generated_at": string | null,"id": string,"status": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "brief_date": string,"content"?: NonNullable<Json>,"created_at"?: string,"finding_ids"?: (string)[],"generated_at"?: string | null,"id"?: string,"status"?: string,"user_id": string
                  }
                  Update: {
                    "brief_date"?: string,"content"?: NonNullable<Json>,"created_at"?: string,"finding_ids"?: (string)[],"generated_at"?: string | null,"id"?: string,"status"?: string,"user_id"?: string
                  }
                  Relationships: [
                    
                  ]
                },"email_log": {
                  Row: {
                    "created_at": string,"error": string | null,"id": string,"kind": string,"meta": NonNullable<Json>,"provider_message_id": string | null,"status": string,"subject": string | null,"to_email": string,"user_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"error"?: string | null,"id"?: string,"kind": string,"meta"?: NonNullable<Json>,"provider_message_id"?: string | null,"status"?: string,"subject"?: string | null,"to_email": string,"user_id"?: string | null
                  }
                  Update: {
                    "created_at"?: string,"error"?: string | null,"id"?: string,"kind"?: string,"meta"?: NonNullable<Json>,"provider_message_id"?: string | null,"status"?: string,"subject"?: string | null,"to_email"?: string,"user_id"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"email_preferences": {
                  Row: {
                    "content_alerts": boolean,"digest": string,"last_alert_at": string | null,"last_digest_at": string | null,"product_updates": boolean,"research_complete": boolean,"unsubscribed_all": boolean,"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "content_alerts"?: boolean,"digest"?: string,"last_alert_at"?: string | null,"last_digest_at"?: string | null,"product_updates"?: boolean,"research_complete"?: boolean,"unsubscribed_all"?: boolean,"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "content_alerts"?: boolean,"digest"?: string,"last_alert_at"?: string | null,"last_digest_at"?: string | null,"product_updates"?: boolean,"research_complete"?: boolean,"unsubscribed_all"?: boolean,"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    
                  ]
                },"finding_posts": {
                  Row: {
                    "finding_id": string,"post_id": string,"role": string
                  }
                  ComputedFields: never
                  Insert: {
                    "finding_id": string,"post_id": string,"role"?: string
                  }
                  Update: {
                    "finding_id"?: string,"post_id"?: string,"role"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "finding_posts_finding_id_fkey"
      columns: ["finding_id"]
isOneToOne: false
      referencedRelation: "findings"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "finding_posts_post_id_fkey"
      columns: ["post_id"]
isOneToOne: false
      referencedRelation: "posts"
      referencedColumns: ["id"]
    }
                  ]
                },"findings": {
                  Row: {
                    "body": NonNullable<Json>,"created_at": string,"evidence_count": number,"evidence_level": string,"first_seen_at": string,"id": string,"independent_creators": number,"kind": string,"last_confirmed_at": string,"lens": string | null,"novelty_key": string,"score": number,"source_run_id": string | null,"status": string,"summary": string,"title": string,"topic_id": string | null,"updated_at": string,"valid_until": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "body"?: NonNullable<Json>,"created_at"?: string,"evidence_count"?: number,"evidence_level"?: string,"first_seen_at"?: string,"id"?: string,"independent_creators"?: number,"kind": string,"last_confirmed_at"?: string,"lens"?: string | null,"novelty_key": string,"score"?: number,"source_run_id"?: string | null,"status"?: string,"summary"?: string,"title": string,"topic_id"?: string | null,"updated_at"?: string,"valid_until"?: string | null
                  }
                  Update: {
                    "body"?: NonNullable<Json>,"created_at"?: string,"evidence_count"?: number,"evidence_level"?: string,"first_seen_at"?: string,"id"?: string,"independent_creators"?: number,"kind"?: string,"last_confirmed_at"?: string,"lens"?: string | null,"novelty_key"?: string,"score"?: number,"source_run_id"?: string | null,"status"?: string,"summary"?: string,"title"?: string,"topic_id"?: string | null,"updated_at"?: string,"valid_until"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "findings_source_run_id_fkey"
      columns: ["source_run_id"]
isOneToOne: false
      referencedRelation: "research_runs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "findings_topic_id_fkey"
      columns: ["topic_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    }
                  ]
                },"jobs": {
                  Row: {
                    "attempts": number,"background": boolean,"created_at": string,"dedupe_key": string | null,"error": string | null,"finished_at": string | null,"id": string,"kind": string,"lens": string | null,"locked_by": string | null,"locked_until": string | null,"max_attempts": number,"paid": boolean,"payload": NonNullable<Json>,"priority": number,"result": Json | null,"run_at": string,"run_id": string | null,"started_at": string | null,"status": string,"updated_at": string,"user_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "attempts"?: number,"background"?: boolean,"created_at"?: string,"dedupe_key"?: string | null,"error"?: string | null,"finished_at"?: string | null,"id"?: string,"kind": string,"lens"?: string | null,"locked_by"?: string | null,"locked_until"?: string | null,"max_attempts"?: number,"paid"?: boolean,"payload"?: NonNullable<Json>,"priority"?: number,"result"?: Json | null,"run_at"?: string,"run_id"?: string | null,"started_at"?: string | null,"status"?: string,"updated_at"?: string,"user_id"?: string | null
                  }
                  Update: {
                    "attempts"?: number,"background"?: boolean,"created_at"?: string,"dedupe_key"?: string | null,"error"?: string | null,"finished_at"?: string | null,"id"?: string,"kind"?: string,"lens"?: string | null,"locked_by"?: string | null,"locked_until"?: string | null,"max_attempts"?: number,"paid"?: boolean,"payload"?: NonNullable<Json>,"priority"?: number,"result"?: Json | null,"run_at"?: string,"run_id"?: string | null,"started_at"?: string | null,"status"?: string,"updated_at"?: string,"user_id"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"post_analysis": {
                  Row: {
                    "analyzed_at": string,"angle": string | null,"audience_signal": string | null,"content_type": string | null,"controversy": number | null,"emotion": string | null,"format": string | null,"hook": string | null,"hook_type": string | null,"is_promotional": boolean | null,"model": string | null,"narrative": string | null,"post_id": string,"summary": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "analyzed_at"?: string,"angle"?: string | null,"audience_signal"?: string | null,"content_type"?: string | null,"controversy"?: number | null,"emotion"?: string | null,"format"?: string | null,"hook"?: string | null,"hook_type"?: string | null,"is_promotional"?: boolean | null,"model"?: string | null,"narrative"?: string | null,"post_id": string,"summary"?: string | null
                  }
                  Update: {
                    "analyzed_at"?: string,"angle"?: string | null,"audience_signal"?: string | null,"content_type"?: string | null,"controversy"?: number | null,"emotion"?: string | null,"format"?: string | null,"hook"?: string | null,"hook_type"?: string | null,"is_promotional"?: boolean | null,"model"?: string | null,"narrative"?: string | null,"post_id"?: string,"summary"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "post_analysis_post_id_fkey"
      columns: ["post_id"]
isOneToOne: true
      referencedRelation: "posts"
      referencedColumns: ["id"]
    }
                  ]
                },"post_observations": {
                  Row: {
                    "author_followers": number | null,"bookmarks": number | null,"cited": boolean,"flags": (string)[],"id": number,"likes": number | null,"observed_at": string,"post_id": string,"provider_call_id": string | null,"quotes": number | null,"replies": number | null,"reposts": number | null,"source": string,"views": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "author_followers"?: number | null,"bookmarks"?: number | null,"cited"?: boolean,"flags"?: (string)[],"id"?: never,"likes"?: number | null,"observed_at"?: string,"post_id": string,"provider_call_id"?: string | null,"quotes"?: number | null,"replies"?: number | null,"reposts"?: number | null,"source": string,"views"?: number | null
                  }
                  Update: {
                    "author_followers"?: number | null,"bookmarks"?: number | null,"cited"?: boolean,"flags"?: (string)[],"id"?: never,"likes"?: number | null,"observed_at"?: string,"post_id"?: string,"provider_call_id"?: string | null,"quotes"?: number | null,"replies"?: number | null,"reposts"?: number | null,"source"?: string,"views"?: number | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "post_observations_post_id_fkey"
      columns: ["post_id"]
isOneToOne: false
      referencedRelation: "posts"
      referencedColumns: ["id"]
    }
                  ]
                },"post_topics": {
                  Row: {
                    "assessed_at": string,"post_id": string,"reason": string | null,"relevance": number,"topic_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "assessed_at"?: string,"post_id": string,"reason"?: string | null,"relevance": number,"topic_id": string
                  }
                  Update: {
                    "assessed_at"?: string,"post_id"?: string,"reason"?: string | null,"relevance"?: number,"topic_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "post_topics_post_id_fkey"
      columns: ["post_id"]
isOneToOne: false
      referencedRelation: "posts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "post_topics_topic_id_fkey"
      columns: ["topic_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    }
                  ]
                },"posts": {
                  Row: {
                    "assessed_at": string | null,"assessment": Json | null,"author_followers": number | null,"bookmarks": number | null,"classification": string | null,"created_at": string,"creator_id": string,"discovered_via": string,"evidence": string,"first_seen_at": string,"id": string,"lang": string | null,"last_seen_at": string,"likes": number | null,"media_type": string,"metrics_observed_at": string | null,"observation_count": number,"performance_score": number | null,"platform": string,"platform_post_id": string,"post_type": string,"posted_at": string,"quotes": number | null,"replies": number | null,"reposts": number | null,"status": string,"status_reason": string | null,"text": string | null,"tsv": unknown,"updated_at": string,"url": string,"views": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "assessed_at"?: string | null,"assessment"?: Json | null,"author_followers"?: number | null,"bookmarks"?: number | null,"classification"?: string | null,"created_at"?: string,"creator_id": string,"discovered_via"?: string,"evidence"?: string,"first_seen_at"?: string,"id"?: string,"lang"?: string | null,"last_seen_at"?: string,"likes"?: number | null,"media_type"?: string,"metrics_observed_at"?: string | null,"observation_count"?: number,"performance_score"?: number | null,"platform"?: string,"platform_post_id": string,"post_type"?: string,"posted_at": string,"quotes"?: number | null,"replies"?: number | null,"reposts"?: number | null,"status"?: string,"status_reason"?: string | null,"text"?: string | null,"tsv"?: never,"updated_at"?: string,"url": string,"views"?: number | null
                  }
                  Update: {
                    "assessed_at"?: string | null,"assessment"?: Json | null,"author_followers"?: number | null,"bookmarks"?: number | null,"classification"?: string | null,"created_at"?: string,"creator_id"?: string,"discovered_via"?: string,"evidence"?: string,"first_seen_at"?: string,"id"?: string,"lang"?: string | null,"last_seen_at"?: string,"likes"?: number | null,"media_type"?: string,"metrics_observed_at"?: string | null,"observation_count"?: number,"performance_score"?: number | null,"platform"?: string,"platform_post_id"?: string,"post_type"?: string,"posted_at"?: string,"quotes"?: number | null,"replies"?: number | null,"reposts"?: number | null,"status"?: string,"status_reason"?: string | null,"text"?: string | null,"tsv"?: never,"updated_at"?: string,"url"?: string,"views"?: number | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "posts_creator_id_fkey"
      columns: ["creator_id"]
isOneToOne: false
      referencedRelation: "creators"
      referencedColumns: ["id"]
    }
                  ]
                },"profiles": {
                  Row: {
                    "business_context": string | null,"closed_at": string | null,"created_at": string,"display_name": string | null,"focus": NonNullable<Json>,"last_seen_at": string | null,"onboarding_status": string,"referral_code": string,"referred_by": string | null,"theme": string,"timezone": string | null,"updated_at": string,"user_id": string,"welcome_email_sent_at": string | null,"x_handle": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "business_context"?: string | null,"closed_at"?: string | null,"created_at"?: string,"display_name"?: string | null,"focus"?: NonNullable<Json>,"last_seen_at"?: string | null,"onboarding_status"?: string,"referral_code"?: string,"referred_by"?: string | null,"theme"?: string,"timezone"?: string | null,"updated_at"?: string,"user_id": string,"welcome_email_sent_at"?: string | null,"x_handle"?: string | null
                  }
                  Update: {
                    "business_context"?: string | null,"closed_at"?: string | null,"created_at"?: string,"display_name"?: string | null,"focus"?: NonNullable<Json>,"last_seen_at"?: string | null,"onboarding_status"?: string,"referral_code"?: string,"referred_by"?: string | null,"theme"?: string,"timezone"?: string | null,"updated_at"?: string,"user_id"?: string,"welcome_email_sent_at"?: string | null,"x_handle"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"provider_calls": {
                  Row: {
                    "cached_input_tokens": number | null,"candidates": number | null,"cost_source": string,"cost_ticks": number | null,"cost_usd": number | null,"created_at": string,"duplicate_posts": number | null,"duration_ms": number | null,"error_code": string | null,"error_message": string | null,"fingerprint": string | null,"http_status": number | null,"id": string,"input_tokens": number | null,"job_id": string | null,"lens": string | null,"model": string,"new_creators": number | null,"new_posts": number | null,"operation": string,"origin": string,"output_tokens": number | null,"posts_fetched": number | null,"provider": string,"reasoning_tokens": number | null,"rejected_items": number | null,"response_id": string | null,"run_id": string | null,"search_calls": number | null,"status": string,"tool_calls": Json | null,"user_id": string | null,"users_fetched": number | null
                  }
                  ComputedFields: never
                  Insert: {
                    "cached_input_tokens"?: number | null,"candidates"?: number | null,"cost_source"?: string,"cost_ticks"?: number | null,"cost_usd"?: number | null,"created_at"?: string,"duplicate_posts"?: number | null,"duration_ms"?: number | null,"error_code"?: string | null,"error_message"?: string | null,"fingerprint"?: string | null,"http_status"?: number | null,"id"?: string,"input_tokens"?: number | null,"job_id"?: string | null,"lens"?: string | null,"model": string,"new_creators"?: number | null,"new_posts"?: number | null,"operation": string,"origin": string,"output_tokens"?: number | null,"posts_fetched"?: number | null,"provider"?: string,"reasoning_tokens"?: number | null,"rejected_items"?: number | null,"response_id"?: string | null,"run_id"?: string | null,"search_calls"?: number | null,"status": string,"tool_calls"?: Json | null,"user_id"?: string | null,"users_fetched"?: number | null
                  }
                  Update: {
                    "cached_input_tokens"?: number | null,"candidates"?: number | null,"cost_source"?: string,"cost_ticks"?: number | null,"cost_usd"?: number | null,"created_at"?: string,"duplicate_posts"?: number | null,"duration_ms"?: number | null,"error_code"?: string | null,"error_message"?: string | null,"fingerprint"?: string | null,"http_status"?: number | null,"id"?: string,"input_tokens"?: number | null,"job_id"?: string | null,"lens"?: string | null,"model"?: string,"new_creators"?: number | null,"new_posts"?: number | null,"operation"?: string,"origin"?: string,"output_tokens"?: number | null,"posts_fetched"?: number | null,"provider"?: string,"reasoning_tokens"?: number | null,"rejected_items"?: number | null,"response_id"?: string | null,"run_id"?: string | null,"search_calls"?: number | null,"status"?: string,"tool_calls"?: Json | null,"user_id"?: string | null,"users_fetched"?: number | null
                  }
                  Relationships: [
                    
                  ]
                },"ranking_entries": {
                  Row: {
                    "creator_id": string,"grade": string | null,"opted_in_at": string,"score": number | null,"status": string,"submitted_by": string | null,"topic_id": string | null,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "creator_id": string,"grade"?: string | null,"opted_in_at"?: string,"score"?: number | null,"status"?: string,"submitted_by"?: string | null,"topic_id"?: string | null,"updated_at"?: string
                  }
                  Update: {
                    "creator_id"?: string,"grade"?: string | null,"opted_in_at"?: string,"score"?: number | null,"status"?: string,"submitted_by"?: string | null,"topic_id"?: string | null,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "ranking_entries_creator_id_fkey"
      columns: ["creator_id"]
isOneToOne: true
      referencedRelation: "creators"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "ranking_entries_topic_id_fkey"
      columns: ["topic_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    }
                  ]
                },"rate_limits": {
                  Row: {
                    "bucket": string,"count": number,"window_start": string
                  }
                  ComputedFields: never
                  Insert: {
                    "bucket": string,"count"?: number,"window_start": string
                  }
                  Update: {
                    "bucket"?: string,"count"?: number,"window_start"?: string
                  }
                  Relationships: [
                    
                  ]
                },"referral_visits": {
                  Row: {
                    "code": string,"day": string,"visits": number
                  }
                  ComputedFields: never
                  Insert: {
                    "code": string,"day"?: string,"visits"?: number
                  }
                  Update: {
                    "code"?: string,"day"?: string,"visits"?: number
                  }
                  Relationships: [
                    
                  ]
                },"referrals": {
                  Row: {
                    "activated_at": string | null,"code": string,"created_at": string,"id": string,"referred_user_id": string,"referrer_user_id": string,"status": string,"verified_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "activated_at"?: string | null,"code": string,"created_at"?: string,"id"?: string,"referred_user_id": string,"referrer_user_id": string,"status"?: string,"verified_at"?: string | null
                  }
                  Update: {
                    "activated_at"?: string | null,"code"?: string,"created_at"?: string,"id"?: string,"referred_user_id"?: string,"referrer_user_id"?: string,"status"?: string,"verified_at"?: string | null
                  }
                  Relationships: [
                    
                  ]
                },"removal_requests": {
                  Row: {
                    "created_at": string,"id": string,"kind": string,"reason": string | null,"reference": string,"requester_email": string | null,"resolved_at": string | null,"resolved_by": string | null,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id"?: string,"kind": string,"reason"?: string | null,"reference": string,"requester_email"?: string | null,"resolved_at"?: string | null,"resolved_by"?: string | null,"status"?: string
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"kind"?: string,"reason"?: string | null,"reference"?: string,"requester_email"?: string | null,"resolved_at"?: string | null,"resolved_by"?: string | null,"status"?: string
                  }
                  Relationships: [
                    
                  ]
                },"research_messages": {
                  Row: {
                    "content": string,"created_at": string,"data": Json | null,"id": string,"kind": string,"role": string,"run_id": string | null,"session_id": string,"status": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "content"?: string,"created_at"?: string,"data"?: Json | null,"id"?: string,"kind": string,"role": string,"run_id"?: string | null,"session_id": string,"status"?: string,"user_id": string
                  }
                  Update: {
                    "content"?: string,"created_at"?: string,"data"?: Json | null,"id"?: string,"kind"?: string,"role"?: string,"run_id"?: string | null,"session_id"?: string,"status"?: string,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "research_messages_run_id_fkey"
      columns: ["run_id"]
isOneToOne: false
      referencedRelation: "research_runs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "research_messages_session_id_fkey"
      columns: ["session_id"]
isOneToOne: false
      referencedRelation: "research_sessions"
      referencedColumns: ["id"]
    }
                  ]
                },"research_runs": {
                  Row: {
                    "brief": Json | null,"completed_at": string | null,"cost_usd": number,"created_at": string,"depth": string,"error": Json | null,"heartbeat_at": string | null,"id": string,"mission": Json | null,"notified_at": string | null,"notify_on_complete": boolean,"origin": string,"phase": string,"policy": NonNullable<Json>,"progress": NonNullable<Json>,"quality": Json | null,"question": string,"report": Json | null,"round": number,"session_id": string | null,"started_at": string | null,"stats": NonNullable<Json>,"status": string,"strategy": NonNullable<Json>,"topic_id": string | null,"updated_at": string,"user_id": string | null,"viewed_at": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "brief"?: Json | null,"completed_at"?: string | null,"cost_usd"?: number,"created_at"?: string,"depth"?: string,"error"?: Json | null,"heartbeat_at"?: string | null,"id"?: string,"mission"?: Json | null,"notified_at"?: string | null,"notify_on_complete"?: boolean,"origin": string,"phase"?: string,"policy"?: NonNullable<Json>,"progress"?: NonNullable<Json>,"quality"?: Json | null,"question": string,"report"?: Json | null,"round"?: number,"session_id"?: string | null,"started_at"?: string | null,"stats"?: NonNullable<Json>,"status"?: string,"strategy"?: NonNullable<Json>,"topic_id"?: string | null,"updated_at"?: string,"user_id"?: string | null,"viewed_at"?: string | null
                  }
                  Update: {
                    "brief"?: Json | null,"completed_at"?: string | null,"cost_usd"?: number,"created_at"?: string,"depth"?: string,"error"?: Json | null,"heartbeat_at"?: string | null,"id"?: string,"mission"?: Json | null,"notified_at"?: string | null,"notify_on_complete"?: boolean,"origin"?: string,"phase"?: string,"policy"?: NonNullable<Json>,"progress"?: NonNullable<Json>,"quality"?: Json | null,"question"?: string,"report"?: Json | null,"round"?: number,"session_id"?: string | null,"started_at"?: string | null,"stats"?: NonNullable<Json>,"status"?: string,"strategy"?: NonNullable<Json>,"topic_id"?: string | null,"updated_at"?: string,"user_id"?: string | null,"viewed_at"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "research_runs_session_id_fkey"
      columns: ["session_id"]
isOneToOne: false
      referencedRelation: "research_sessions"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "research_runs_topic_id_fkey"
      columns: ["topic_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    }
                  ]
                },"research_sessions": {
                  Row: {
                    "context": NonNullable<Json>,"created_at": string,"id": string,"is_saved": boolean,"last_message_at": string,"origin": string,"status": string,"title": string,"topic_ids": (string)[],"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "context"?: NonNullable<Json>,"created_at"?: string,"id"?: string,"is_saved"?: boolean,"last_message_at"?: string,"origin"?: string,"status"?: string,"title"?: string,"topic_ids"?: (string)[],"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "context"?: NonNullable<Json>,"created_at"?: string,"id"?: string,"is_saved"?: boolean,"last_message_at"?: string,"origin"?: string,"status"?: string,"title"?: string,"topic_ids"?: (string)[],"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    
                  ]
                },"run_creators": {
                  Row: {
                    "baseline_id": string | null,"baseline_status": string,"created_at": string,"creator_id": string,"run_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "baseline_id"?: string | null,"baseline_status"?: string,"created_at"?: string,"creator_id": string,"run_id": string
                  }
                  Update: {
                    "baseline_id"?: string | null,"baseline_status"?: string,"created_at"?: string,"creator_id"?: string,"run_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "run_creators_creator_id_fkey"
      columns: ["creator_id"]
isOneToOne: false
      referencedRelation: "creators"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "run_creators_run_id_fkey"
      columns: ["run_id"]
isOneToOne: false
      referencedRelation: "research_runs"
      referencedColumns: ["id"]
    }
                  ]
                },"run_posts": {
                  Row: {
                    "alias": string | null,"classification": string | null,"created_at": string,"post_id": string,"rank": number | null,"reject_reason": string | null,"relevance": number | null,"relevance_reason": string | null,"role": string | null,"round": number,"run_id": string,"search_id": string | null,"source": string
                  }
                  ComputedFields: never
                  Insert: {
                    "alias"?: string | null,"classification"?: string | null,"created_at"?: string,"post_id": string,"rank"?: number | null,"reject_reason"?: string | null,"relevance"?: number | null,"relevance_reason"?: string | null,"role"?: string | null,"round"?: number,"run_id": string,"search_id"?: string | null,"source": string
                  }
                  Update: {
                    "alias"?: string | null,"classification"?: string | null,"created_at"?: string,"post_id"?: string,"rank"?: number | null,"reject_reason"?: string | null,"relevance"?: number | null,"relevance_reason"?: string | null,"role"?: string | null,"round"?: number,"run_id"?: string,"search_id"?: string | null,"source"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "run_posts_post_id_fkey"
      columns: ["post_id"]
isOneToOne: false
      referencedRelation: "posts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "run_posts_run_id_fkey"
      columns: ["run_id"]
isOneToOne: false
      referencedRelation: "research_runs"
      referencedColumns: ["id"]
    }
                  ]
                },"run_searches": {
                  Row: {
                    "angle": NonNullable<Json>,"candidates": number | null,"created_at": string,"error": string | null,"fingerprint": string | null,"finished_at": string | null,"id": string,"leads": Json | null,"lens": string | null,"new_posts": number | null,"notes": string | null,"provider_call_id": string | null,"qualified": number | null,"relevant": number | null,"round": number,"run_id": string,"status": string
                  }
                  ComputedFields: never
                  Insert: {
                    "angle": NonNullable<Json>,"candidates"?: number | null,"created_at"?: string,"error"?: string | null,"fingerprint"?: string | null,"finished_at"?: string | null,"id"?: string,"leads"?: Json | null,"lens"?: string | null,"new_posts"?: number | null,"notes"?: string | null,"provider_call_id"?: string | null,"qualified"?: number | null,"relevant"?: number | null,"round"?: number,"run_id": string,"status"?: string
                  }
                  Update: {
                    "angle"?: NonNullable<Json>,"candidates"?: number | null,"created_at"?: string,"error"?: string | null,"fingerprint"?: string | null,"finished_at"?: string | null,"id"?: string,"leads"?: Json | null,"lens"?: string | null,"new_posts"?: number | null,"notes"?: string | null,"provider_call_id"?: string | null,"qualified"?: number | null,"relevant"?: number | null,"round"?: number,"run_id"?: string,"status"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "run_searches_run_id_fkey"
      columns: ["run_id"]
isOneToOne: false
      referencedRelation: "research_runs"
      referencedColumns: ["id"]
    }
                  ]
                },"saved_items": {
                  Row: {
                    "created_at": string,"draft_id": string | null,"finding_id": string | null,"id": string,"kind": string,"note": string | null,"post_id": string | null,"session_id": string | null,"source": string,"tags": (string)[],"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"draft_id"?: string | null,"finding_id"?: string | null,"id"?: string,"kind": string,"note"?: string | null,"post_id"?: string | null,"session_id"?: string | null,"source"?: string,"tags"?: (string)[],"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"draft_id"?: string | null,"finding_id"?: string | null,"id"?: string,"kind"?: string,"note"?: string | null,"post_id"?: string | null,"session_id"?: string | null,"source"?: string,"tags"?: (string)[],"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "saved_items_draft_id_fkey"
      columns: ["draft_id"]
isOneToOne: false
      referencedRelation: "content_drafts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "saved_items_finding_id_fkey"
      columns: ["finding_id"]
isOneToOne: false
      referencedRelation: "findings"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "saved_items_post_id_fkey"
      columns: ["post_id"]
isOneToOne: false
      referencedRelation: "posts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "saved_items_session_id_fkey"
      columns: ["session_id"]
isOneToOne: false
      referencedRelation: "research_sessions"
      referencedColumns: ["id"]
    }
                  ]
                },"search_ledger": {
                  Row: {
                    "fingerprint": string,"kind": string,"last_candidates": number | null,"last_new_posts": number | null,"last_qualified": number | null,"last_run_at": string,"params": NonNullable<Json>,"post_ids": (string)[],"provider_call_id": string | null,"reuse_count": number,"run_count": number,"topic_id": string | null
                  }
                  ComputedFields: never
                  Insert: {
                    "fingerprint": string,"kind": string,"last_candidates"?: number | null,"last_new_posts"?: number | null,"last_qualified"?: number | null,"last_run_at"?: string,"params"?: NonNullable<Json>,"post_ids"?: (string)[],"provider_call_id"?: string | null,"reuse_count"?: number,"run_count"?: number,"topic_id"?: string | null
                  }
                  Update: {
                    "fingerprint"?: string,"kind"?: string,"last_candidates"?: number | null,"last_new_posts"?: number | null,"last_qualified"?: number | null,"last_run_at"?: string,"params"?: NonNullable<Json>,"post_ids"?: (string)[],"provider_call_id"?: string | null,"reuse_count"?: number,"run_count"?: number,"topic_id"?: string | null
                  }
                  Relationships: [
                    {
      foreignKeyName: "search_ledger_topic_id_fkey"
      columns: ["topic_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    }
                  ]
                },"settings": {
                  Row: {
                    "key": string,"updated_at": string,"updated_by": string | null,"value": NonNullable<Json>
                  }
                  ComputedFields: never
                  Insert: {
                    "key": string,"updated_at"?: string,"updated_by"?: string | null,"value": NonNullable<Json>
                  }
                  Update: {
                    "key"?: string,"updated_at"?: string,"updated_by"?: string | null,"value"?: NonNullable<Json>
                  }
                  Relationships: [
                    
                  ]
                },"shares": {
                  Row: {
                    "created_at": string,"creator_report_id": string | null,"draft_id": string | null,"kind": string,"revoked_at": string | null,"run_id": string | null,"session_id": string | null,"snapshot": NonNullable<Json>,"title": string,"token": string,"user_id": string,"view_count": number
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"creator_report_id"?: string | null,"draft_id"?: string | null,"kind": string,"revoked_at"?: string | null,"run_id"?: string | null,"session_id"?: string | null,"snapshot": NonNullable<Json>,"title"?: string,"token": string,"user_id": string,"view_count"?: number
                  }
                  Update: {
                    "created_at"?: string,"creator_report_id"?: string | null,"draft_id"?: string | null,"kind"?: string,"revoked_at"?: string | null,"run_id"?: string | null,"session_id"?: string | null,"snapshot"?: NonNullable<Json>,"title"?: string,"token"?: string,"user_id"?: string,"view_count"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "shares_creator_report_id_fkey"
      columns: ["creator_report_id"]
isOneToOne: false
      referencedRelation: "creator_reports"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "shares_draft_id_fkey"
      columns: ["draft_id"]
isOneToOne: false
      referencedRelation: "content_drafts"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "shares_run_id_fkey"
      columns: ["run_id"]
isOneToOne: false
      referencedRelation: "research_runs"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "shares_session_id_fkey"
      columns: ["session_id"]
isOneToOne: false
      referencedRelation: "research_sessions"
      referencedColumns: ["id"]
    }
                  ]
                },"system_events": {
                  Row: {
                    "code": string | null,"created_at": string,"detail": NonNullable<Json>,"id": number,"level": string,"message": string,"source": string
                  }
                  ComputedFields: never
                  Insert: {
                    "code"?: string | null,"created_at"?: string,"detail"?: NonNullable<Json>,"id"?: never,"level"?: string,"message": string,"source": string
                  }
                  Update: {
                    "code"?: string | null,"created_at"?: string,"detail"?: NonNullable<Json>,"id"?: never,"level"?: string,"message"?: string,"source"?: string
                  }
                  Relationships: [
                    
                  ]
                },"topic_lens_state": {
                  Row: {
                    "consecutive_empty": number,"last_run_at": string | null,"last_run_id": string | null,"last_yield": number | null,"lens": string,"next_due_at": string | null,"topic_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "consecutive_empty"?: number,"last_run_at"?: string | null,"last_run_id"?: string | null,"last_yield"?: number | null,"lens": string,"next_due_at"?: string | null,"topic_id": string
                  }
                  Update: {
                    "consecutive_empty"?: number,"last_run_at"?: string | null,"last_run_id"?: string | null,"last_yield"?: number | null,"lens"?: string,"next_due_at"?: string | null,"topic_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "topic_lens_state_topic_id_fkey"
      columns: ["topic_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    }
                  ]
                },"topic_relations": {
                  Row: {
                    "created_at": string,"evidence_count": number,"kind": string,"related_topic_id": string,"topic_id": string,"updated_at": string,"weight": number
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"evidence_count"?: number,"kind"?: string,"related_topic_id": string,"topic_id": string,"updated_at"?: string,"weight"?: number
                  }
                  Update: {
                    "created_at"?: string,"evidence_count"?: number,"kind"?: string,"related_topic_id"?: string,"topic_id"?: string,"updated_at"?: string,"weight"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "topic_relations_related_topic_id_fkey"
      columns: ["related_topic_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "topic_relations_topic_id_fkey"
      columns: ["topic_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    }
                  ]
                },"topics": {
                  Row: {
                    "aliases": (string)[],"cohort": Json | null,"cohort_computed_at": string | null,"created_at": string,"demand_score": number,"description": string | null,"follower_count": number,"guidance": NonNullable<Json>,"id": string,"is_public": boolean,"last_demand_at": string | null,"merged_into": string | null,"name": string,"origin": string,"parent_id": string | null,"post_count": number,"qualified_post_count": number,"research_count": number,"slug": string,"status": string,"updated_at": string
                  }
                  ComputedFields: never
                  Insert: {
                    "aliases"?: (string)[],"cohort"?: Json | null,"cohort_computed_at"?: string | null,"created_at"?: string,"demand_score"?: number,"description"?: string | null,"follower_count"?: number,"guidance"?: NonNullable<Json>,"id"?: string,"is_public"?: boolean,"last_demand_at"?: string | null,"merged_into"?: string | null,"name": string,"origin"?: string,"parent_id"?: string | null,"post_count"?: number,"qualified_post_count"?: number,"research_count"?: number,"slug": string,"status"?: string,"updated_at"?: string
                  }
                  Update: {
                    "aliases"?: (string)[],"cohort"?: Json | null,"cohort_computed_at"?: string | null,"created_at"?: string,"demand_score"?: number,"description"?: string | null,"follower_count"?: number,"guidance"?: NonNullable<Json>,"id"?: string,"is_public"?: boolean,"last_demand_at"?: string | null,"merged_into"?: string | null,"name"?: string,"origin"?: string,"parent_id"?: string | null,"post_count"?: number,"qualified_post_count"?: number,"research_count"?: number,"slug"?: string,"status"?: string,"updated_at"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "topics_merged_into_fkey"
      columns: ["merged_into"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "topics_parent_id_fkey"
      columns: ["parent_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    }
                  ]
                },"user_finding_state": {
                  Row: {
                    "dismissed_at": string | null,"finding_id": string,"seen_at": string | null,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "dismissed_at"?: string | null,"finding_id": string,"seen_at"?: string | null,"user_id": string
                  }
                  Update: {
                    "dismissed_at"?: string | null,"finding_id"?: string,"seen_at"?: string | null,"user_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "user_finding_state_finding_id_fkey"
      columns: ["finding_id"]
isOneToOne: false
      referencedRelation: "findings"
      referencedColumns: ["id"]
    }
                  ]
                },"user_roles": {
                  Row: {
                    "granted_at": string,"granted_by": string | null,"role": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "granted_at"?: string,"granted_by"?: string | null,"role": string,"user_id": string
                  }
                  Update: {
                    "granted_at"?: string,"granted_by"?: string | null,"role"?: string,"user_id"?: string
                  }
                  Relationships: [
                    
                  ]
                },"user_topics": {
                  Row: {
                    "created_at": string,"source": string,"topic_id": string,"user_id": string,"weight": number
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"source"?: string,"topic_id": string,"user_id": string,"weight"?: number
                  }
                  Update: {
                    "created_at"?: string,"source"?: string,"topic_id"?: string,"user_id"?: string,"weight"?: number
                  }
                  Relationships: [
                    {
      foreignKeyName: "user_topics_topic_id_fkey"
      columns: ["topic_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    }
                  ]
                },"watchlist_items": {
                  Row: {
                    "created_at": string,"creator_id": string | null,"id": string,"kind": string,"topic_id": string | null,"user_id": string,"watchlist_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"creator_id"?: string | null,"id"?: string,"kind": string,"topic_id"?: string | null,"user_id": string,"watchlist_id": string
                  }
                  Update: {
                    "created_at"?: string,"creator_id"?: string | null,"id"?: string,"kind"?: string,"topic_id"?: string | null,"user_id"?: string,"watchlist_id"?: string
                  }
                  Relationships: [
                    {
      foreignKeyName: "watchlist_items_creator_id_fkey"
      columns: ["creator_id"]
isOneToOne: false
      referencedRelation: "creators"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "watchlist_items_topic_id_fkey"
      columns: ["topic_id"]
isOneToOne: false
      referencedRelation: "topics"
      referencedColumns: ["id"]
    },{
      foreignKeyName: "watchlist_items_watchlist_id_fkey"
      columns: ["watchlist_id"]
isOneToOne: false
      referencedRelation: "watchlists"
      referencedColumns: ["id"]
    }
                  ]
                },"watchlists": {
                  Row: {
                    "created_at": string,"id": string,"name": string,"updated_at": string,"user_id": string
                  }
                  ComputedFields: never
                  Insert: {
                    "created_at"?: string,"id"?: string,"name": string,"updated_at"?: string,"user_id": string
                  }
                  Update: {
                    "created_at"?: string,"id"?: string,"name"?: string,"updated_at"?: string,"user_id"?: string
                  }
                  Relationships: [
                    
                  ]
                }
          }
          Views: {
            [_ in never]: never
          }
          Functions: {
            "account_by_email":
{ Args: { "p_email": string }; Returns: {
              "choose_password": boolean,"closed_at": string,"created_at": string,"created_here": boolean,"disabled": boolean,"email_confirmed": boolean,"has_profile": boolean,"user_id": string
            }[]
                           },
"account_state":
{ Args: { "p_user_id": string }; Returns: {
              "closed_at": string,"has_profile": boolean,"is_admin_role": boolean
            }[]
                           },
"claim_jobs":
{ Args: { "p_held_lenses"?: (string)[],"p_hold_background"?: boolean,"p_hold_paid"?: boolean,"p_lease_seconds"?: number,"p_limit"?: number,"p_max_running"?: number,"p_worker": string }; Returns: {
              "attempts": number,
"background": boolean,
"created_at": string,
"dedupe_key": string | null,
"error": string | null,
"finished_at": string | null,
"id": string,
"kind": string,
"lens": string | null,
"locked_by": string | null,
"locked_until": string | null,
"max_attempts": number,
"paid": boolean,
"payload": NonNullable<Json>,
"priority": number,
"result": Json | null,
"run_at": string,
"run_id": string | null,
"started_at": string | null,
"status": string,
"updated_at": string,
"user_id": string | null
            }[]
                          SetofOptions: {
        from: "*"
        to: "jobs"
        isOneToOne: false
        isSetofReturn: true
      } },
"close_profile":
{ Args: { "p_user_id": string }; Returns: undefined
                           },
"complete_job":
{ Args: { "p_id": string,"p_result"?: Json,"p_worker": string }; Returns: boolean
                           },
"compute_topic_cohort":
{ Args: { "p_min_relevance"?: number,"p_topic_id": string,"p_window_days"?: number }; Returns: Json
                           },
"cost_breakdown":
{ Args: { "p_dimension": string,"p_from": string,"p_to": string }; Returns: {
              "bucket": string,"cached_input_tokens": number,"calls": number,"cost_usd": number,"duplicate_posts": number,"estimated_cost_usd": number,"failed_calls": number,"failed_cost_usd": number,"input_tokens": number,"measured_cost_usd": number,"new_creators": number,"new_posts": number,"output_tokens": number,"posts_fetched": number,"reasoning_tokens": number,"search_calls": number,"users_fetched": number
            }[]
                           },
"creator_report_add_cost":
{ Args: { "p_cost": number,"p_id": string }; Returns: undefined
                           },
"decay_topic_demand":
{ Args: { "p_factor"?: number,"p_follower_weight"?: number }; Returns: number
                           },
"due_topic_lenses":
{ Args: { "p_limit"?: number,"p_min_demand"?: number,"p_now"?: string }; Returns: {
              "demand_score": number,"lenses": (string)[],"never_swept": boolean,"topic_id": string
            }[]
                           },
"enqueue_job":
{ Args: { "p_background"?: boolean,"p_dedupe_key"?: string,"p_kind": string,"p_lens"?: string,"p_max_attempts"?: number,"p_paid"?: boolean,"p_payload"?: Json,"p_priority"?: number,"p_run_at"?: string,"p_run_id"?: string,"p_user_id"?: string }; Returns: string
                           },
"extend_job":
{ Args: { "p_id": string,"p_lease_seconds"?: number,"p_worker": string }; Returns: boolean
                           },
"fail_job":
{ Args: { "p_delay_seconds"?: number,"p_error": string,"p_id": string,"p_retry"?: boolean,"p_worker": string }; Returns: string
                           },
"jsonb_add_numbers":
{ Args: { "p_base": Json,"p_delta": Json }; Returns: Json
                           },
"legacy_footprint":
{ Args: { "p_user_id": string }; Returns: boolean
                           },
"new_referral_code":
{ Args: Record<PropertyKey, never>; Returns: string
                           },
"peek_rate_limit":
{ Args: { "p_bucket": string,"p_window_seconds": number }; Returns: number
                           },
"progress_upsert":
{ Args: { "p_progress": Json,"p_step": Json }; Returns: Json
                           },
"purge_rate_limits":
{ Args: { "p_max_rows"?: number }; Returns: number
                           },
"queue_overview":
{ Args: Record<PropertyKey, never>; Returns: {
              "jobs": number,"kind": string,"oldest": string,"status": string
            }[]
                           },
"record_lens_pass":
{ Args: { "p_interval_minutes": number,"p_lens": string,"p_now"?: string,"p_run": string,"p_topic": string,"p_yield": number }; Returns: string
                           },
"record_observations":
{ Args: { "p_items": Json }; Returns: number
                           },
"record_referral_visit":
{ Args: { "p_bucket": string,"p_code": string,"p_limit": number,"p_window_seconds": number }; Returns: boolean
                           },
"refresh_post_metrics":
{ Args: { "p_post_ids": (string)[] }; Returns: undefined
                           },
"reopen_profile":
{ Args: { "p_user_id": string }; Returns: boolean
                           },
"run_update":
{ Args: { "p_cost"?: number,"p_run": string,"p_stats_add"?: Json,"p_stats_set"?: Json,"p_step"?: Json }; Returns: boolean
                           },
"secure_new_objects":
{ Args: Record<PropertyKey, never>; Returns: undefined
                           },
"share_viewed":
{ Args: { "p_token": string }; Returns: undefined
                           },
"take_rate_limit":
{ Args: { "p_bucket": string,"p_cost"?: number,"p_limit": number,"p_window_seconds": number }; Returns: {
              "allowed": boolean,"remaining": number,"reset_at": string,"used": number
            }[]
                           },
"topic_bump":
{ Args: { "p_demand"?: number,"p_research"?: number,"p_topic": string }; Returns: undefined
                           },
"upsert_creators":
{ Args: { "p_items": Json }; Returns: {
              "handle_lower": string,"id": string,"is_new": boolean
            }[]
                           },
"upsert_posts":
{ Args: { "p_items": Json }; Returns: {
              "id": string,"is_new": boolean,"platform_post_id": string
            }[]
                           }
          }
          Enums: {
            [_ in never]: never
          }
          CompositeTypes: {
            [_ in never]: never
          }
        }
}

type DatabaseWithoutInternals = Omit<Database, '__InternalSupabase'>

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "intel">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
  ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
      Row: infer R
    }
    ? R
    : never
  : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Insert: infer I
    }
    ? I
    : never
  : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never
> = DefaultSchemaTableNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
  ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
      Update: infer U
    }
    ? U
    : never
  : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never
> = DefaultSchemaEnumNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
  ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
  : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never
> = PublicCompositeTypeNameOrOptions extends { schema: keyof DatabaseWithoutInternals }
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
  ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
  : never

export const Constants = {
  "intel": {
          Enums: {
            
          }
        }
} as const
