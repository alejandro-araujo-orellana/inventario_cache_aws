variable "environment" {
  description = "El entorno de despliegue: 'staging' (reglas WAF de rate limit en COUNT) o 'prod' (BLOCK)"
  type        = string
  default     = "staging"

  validation {
    condition     = contains(["staging", "prod"], var.environment)
    error_message = "environment debe ser 'staging' o 'prod'."
  }
}

variable "ssh_public_key" {
  description = "Llave publica SSH para las EC2 (contenido de ~/.ssh/api_key.pub). Vacio = sin llave; usar SSM Session Manager"
  type        = string
  default     = ""
}

variable "ssh_allowed_cidrs" {
  description = "CIDRs que pueden entrar por SSH (puerto 22) a las EC2, p. ej. [\"203.0.113.7/32\"]. Vacio = puerto cerrado"
  type        = list(string)
  default     = []
}

variable "safelist_ips" {
  description = "IPs (CIDR) que se saltan las reglas del WAF: VPN corporativa, pentesters autorizados"
  type        = list(string)
  default     = []
}
