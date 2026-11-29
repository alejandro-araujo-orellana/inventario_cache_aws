# Secretos generados por Terraform: nunca se escriben en el codigo.
# Viven en el state (cifrado en S3) y en SSM Parameter Store, de donde los leen las EC2 al arrancar.
# Solo alfanumericos: el valor termina en un .env sin comillas, donde '#', '$' o espacios romperian el parseo.
resource "random_password" "db_master" {
  length  = 40
  special = false
}

resource "random_password" "jwt_secret" {
  length  = 64
  special = false
}

resource "aws_ssm_parameter" "db_password" {
  name        = "/inventario/api/db_password"
  description = "Contrasenia de la base de datos master"
  type        = "SecureString"
  value       = random_password.db_master.result
}

resource "aws_ssm_parameter" "jwt_secret" {
  name        = "/inventario/api/jwt_secret"
  description = "Secreto para firmar tokens JWT"
  type        = "SecureString"
  value       = random_password.jwt_secret.result
}
