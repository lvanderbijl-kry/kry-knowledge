variable "role_arn" {
  type        = string
  default     = ""
  description = "Role to use for running TF, in target accounts"
}

variable "ssm_arn_template" {
  type        = string
  default     = "arn:aws:ssm:eu-west-1:562027994138:parameter/Test/knowledge-service/%s"
  description = "ARN template for SSM parameters, %s will be replaced with the parameter name"
}

variable "ssm_wildcard_arn" {
  type        = string
  default     = "arn:aws:ssm:eu-west-1:562027994138:parameter/Test/knowledge-service/*"
  description = "Wildcard ARN covering all of the service's SSM parameters (execution-role read access)"
}

variable "desired_count" {
  type    = number
  default = 1
}

variable "cpu" {
  type        = number
  default     = 256
  description = "ECS task CPU units (256 = 0.25 vCPU)"
}

variable "memory" {
  type        = number
  default     = 512
  description = "ECS task memory in MB"
}

variable "entra_tenant_id" {
  type        = string
  description = "MS Entra (Azure AD) tenant ID for OIDC authentication on the public ALB"
}

variable "entra_client_id" {
  type        = string
  description = "MS Entra app registration client ID for knowledge-service"
}

variable "entra_client_secret_ssm_path" {
  type        = string
  default     = "/Test/knowledge-service/entra-client-secret"
  description = "SSM parameter path for the Entra OIDC client secret"
}
