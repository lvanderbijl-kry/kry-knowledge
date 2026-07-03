locals {
  service_name       = "knowledge-service"
  service_repository = "knowledge-service"
  service_port       = 8080
  service_path       = "/api/knowledge-service"
  public_host        = "knowledge.platform.kry.pet"
}

module "environment" {
  source = "git@github.com:webbhalsa/terraform-modules.git//environment?ref=v1"
  env    = terraform.workspace
}

# ── ECS Service ──────────────────────────────────────────────────────────────
module "service" {
  source                            = "git@github.com:webbhalsa/terraform-modules.git//public_service?ref=v1"
  service                           = local.service_name
  repository                        = local.service_repository
  port                              = local.service_port
  path                              = local.service_path
  env                               = terraform.workspace
  desired_count                     = var.desired_count
  protocol                          = "HTTP"
  datadog                           = true
  datadog_profiling                 = false
  health_check_path                 = "/_health"
  health_check_grace_period_seconds = 220
  cpu                               = var.cpu
  memory                            = var.memory
  arm64                             = true
  task_role_policies                = [data.aws_iam_policy_document.task_permissions.json]

  environment = [
    {
      name  = "AWS_REGION"
      value = module.environment.environment.vpc.region
    },
  ]

  # Corpus git credential. The service clones webbhalsa/kry-knowledge on boot. This
  # is a *native ECS task-definition secret*: the ECS agent fetches the parameter
  # from SSM using the task's execution role (the ssm:GetParameters grant in
  # aws_iam_role_policy.execution_secrets below) and injects the value directly into
  # the container as GIT_TOKEN — so it is present in process.env at boot without any
  # in-app resolution. (src/secrets.ts also carries a defensive KRY_SECRETS resolver
  # for the Krystals convention, but it is a no-op here since KRY_SECRETS is unset.)
  #
  # For read-path work (C8) a read-only corpus token/deploy-key is sufficient; the
  # write-capable scope is only needed by the later write-path work. The token is
  # provisioned out-of-band in SSM, so its scope is set there — noting the accepted
  # over-grant until the write path lands. The MCP bearer token is wired then too.
  secrets = [
    {
      name      = "GIT_TOKEN"
      valueFrom = format(var.ssm_arn_template, "git-token")
    },
  ]
}

# ── Public ALB registration: Entra OIDC for humans, token-bypass for machines ─
# Register on Dave's public ALB (backend_platform) for host knowledge.platform.kry.pet.
data "aws_ssm_parameter" "entra_client_secret" {
  name            = var.entra_client_secret_ssm_path
  with_decryption = true
}

module "oidc_rule_priority" {
  source       = "git@github.com:webbhalsa/terraform-modules.git//alb_next_priority?ref=v1"
  registry_key = "knowledge-service"
}

# Token-bypass rule: the fleet agents call /mcp and /api/* with a bearer token
# and handle their own auth, so they must skip the browser OIDC flow. Priority
# must be lower (higher precedence) than the OIDC rule so it matches first.
resource "aws_alb_listener_rule" "token_bypass" {
  listener_arn = module.environment.environment.backend_platform.alb_https_listener_arn
  priority     = module.oidc_rule_priority.priority - 1

  condition {
    host_header {
      values = [local.public_host]
    }
  }

  condition {
    path_pattern {
      values = ["/mcp", "/mcp/*", "/api/*"]
    }
  }

  action {
    type             = "forward"
    target_group_arn = module.service.ecs_target_group_id
  }
}

# Entra OIDC rule: everything else on this host goes through the MS Entra
# browser login flow before reaching the service (the read-only human UI).
resource "aws_alb_listener_rule" "public_entra" {
  listener_arn = module.environment.environment.backend_platform.alb_https_listener_arn
  priority     = module.oidc_rule_priority.priority

  condition {
    host_header {
      values = [local.public_host]
    }
  }

  action {
    type  = "authenticate-oidc"
    order = 1

    authenticate_oidc {
      authorization_endpoint = "https://login.microsoftonline.com/${var.entra_tenant_id}/oauth2/v2.0/authorize"
      client_id              = var.entra_client_id
      client_secret          = data.aws_ssm_parameter.entra_client_secret.value
      issuer                 = "https://login.microsoftonline.com/${var.entra_tenant_id}/v2.0"
      token_endpoint         = "https://login.microsoftonline.com/${var.entra_tenant_id}/oauth2/v2.0/token"
      user_info_endpoint     = "https://graph.microsoft.com/oidc/userinfo"
      scope                  = "openid email profile"
    }
  }

  action {
    type             = "forward"
    order            = 2
    target_group_arn = module.service.ecs_target_group_id
  }
}

# ── Extra IAM permissions for the ECS execution role ─────────────────────────
# Allows the execution role to pull the task's secrets from SSM Parameter Store.
# Scoped to the whole service parameter path so new secrets (git token, MCP
# bearer token, …) are covered without editing this policy again.
resource "aws_iam_role_policy" "execution_secrets" {
  name = format("%s-%s-execution-role-policy-secrets", terraform.workspace, local.service_name)
  role = module.service.ecs_execution_role.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["ssm:GetParameters"]
        Resource = [var.ssm_wildcard_arn]
      }
    ]
  })
}

# ── Extra IAM permissions for the ECS task role ──────────────────────────────
# Stub. The task role gains real permissions (e.g. any DynamoDB used for
# operational telemetry / write locks) in later work. sts:GetCallerIdentity is
# a harmless placeholder so the policy document is valid until then.
data "aws_iam_policy_document" "task_permissions" {
  statement {
    sid       = "Placeholder"
    effect    = "Allow"
    actions   = ["sts:GetCallerIdentity"]
    resources = ["*"]
  }
}
