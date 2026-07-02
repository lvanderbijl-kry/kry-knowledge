locals {
  service    = "knowledge-service"
  repository = "knowledge-service"
}

module "cicd" {
  source     = "git@github.com:webbhalsa/terraform-modules.git//cicd_dave?ref=v1"
  service    = local.service
  repository = local.repository
  additional_ecr_principal_org_paths = ["o-vim4eh16ed/*/ou-ivmr-av1yasyj/*"]
}

module "gha_run_terraform" {
  source     = "git@github.com:webbhalsa/terraform-modules.git//gha-run-terraform?ref=v1"
  repository = local.repository
}
