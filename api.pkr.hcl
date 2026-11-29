packer {
	required_plugins {
		amazon = {
			version = ">= 1.2.8"
			source  = "github.com/hashicorp/amazon" 
		}
	}
}

#imagen base
source "amazon-ebs" "ubuntu" {
	ami_name	= "api-inventario-node-${formatdate("YYYYMMDDhhmmss", timestamp())}"
	instance_type	= "t3.micro"
	region		= "us-east-1"

	source_ami_filter {
		filters = {
			name			= "ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-amd64-server-*"
			root-device-type	= "ebs"
			virtualization-type	= "hvm"
		}
		most_recent	= true
		owners		= ["099720109477"] #Canonical, ubuntu oficial
	}
	ssh_username	= "ubuntu"
}

#instruccion de instalacion
build {
	name	= "api-builder"
	sources	= ["source.amazon-ebs.ubuntu"]

	#ejecutar comandos bash para preparar el entorno
	provisioner "shell" {
		inline = [
			"curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -",
			"sudo apt-get install -y nodejs git",
			"sudo npm install -g pm2",
			"mkdir -p /home/ubuntu/inventario-api"
		]
	}
	#se copia todo el codigo fuente del repositorio de la api a la maquina temporal contruida
        provisioner "file" {
                source          = "./"
                destination     = "/home/ubuntu/inventario-api/"
        }
	provisioner "shell" {
		inline = [
			"cd /home/ubuntu/inventario-api",
			"npm install",
			"sudo chown -R ubuntu:ubuntu /home/ubuntu/inventario-api"
		]
	}
}
