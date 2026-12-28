# Security group para el load balancer, publico
resource "aws_security_group" "alb_sg" {
  name        = "alb-security-group"
  description = "Permite trafico http de internet"
  vpc_id      = aws_vpc.main_vpc.id

  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"] #todo el mundo
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1" #todos los protocolos
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = { Name = "alb-sg" }
}
# Security Group para las EC2, Node.js api
resource "aws_security_group" "ec2_sg" {
  name        = "ec2-api-security-group"
  description = "Permite trafico solo desde el ALB y SSH"
  vpc_id      = aws_vpc.main_vpc.id

  #puerto de la api 3000 solo abierto al ALB
  ingress {
    from_port       = 3000
    to_port         = 3000
    protocol        = "tcp"
    security_groups = [aws_security_group.alb_sg.id]
  }
  # SSH solo desde las IPs de var.ssh_allowed_cidrs; sin IPs el puerto queda cerrado
  # (para entrar a una instancia usar SSM Session Manager: aws ssm start-session --target <instance-id>)
  dynamic "ingress" {
    for_each = length(var.ssh_allowed_cidrs) > 0 ? [1] : []
    content {
      from_port   = 22
      to_port     = 22
      protocol    = "tcp"
      cidr_blocks = var.ssh_allowed_cidrs
    }
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"] #todo el mundo
  }
  tags = { Name = "ec2-sg" }
}
# Security group para postgresql y redis, la bd y la cache de esta
resource "aws_security_group" "db_cache_sg" {
  name        = "db-cache-security-group"
  description = "permite trafico solo desde las EC2"
  vpc_id      = aws_vpc.main_vpc.id

  #postgres 5432 solo abierto a las EC2
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.ec2_sg.id]
  }
  #redis 6379 solo a las EC2
  ingress {
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [aws_security_group.ec2_sg.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = { Name = "db-cache-sg" }
}

