#Crear el gafete iam role para las instancias ec2

resource "aws_iam_role" "ec2_sqs_role" {
  name = "ec2-sqs-access-role"

  #solo servidores ec2 pueden usar este gafete
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "ec2.amazonaws.com"
        }
      }
    ]
  })
}

#Darle permisos al gafete, acceso total a sqs
resource "aws_iam_role_policy_attachment" "sqs_access" {
  role       = aws_iam_role.ec2_sqs_role.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSQSFullAccess"
}

#darle permisos al gafete para leer secretos de ssm parameter store
resource "aws_iam_role_policy_attachment" "ssm_access" {
  role       = aws_iam_role.ec2_sqs_role.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMReadOnlyAccess"
}

#permite entrar a las instancias con SSM Session Manager sin abrir el puerto 22
#(p. ej. para correr `npm run crear-admin` contra RDS, que no es accesible desde internet)
resource "aws_iam_role_policy_attachment" "ssm_session_manager" {
  role       = aws_iam_role.ec2_sqs_role.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

#Empaquetar el gafete en un perfil de instancia, lo que se le da al ec2
resource "aws_iam_instance_profile" "ec2_sqs_profile" {
  name = "ec2-sqs-instance-profile"
  role = aws_iam_role.ec2_sqs_role.name
}
