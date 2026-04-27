FROM node:20-alpine
WORKDIR /app

# Copia dependências primeiro (cache do Docker)
COPY package*.json ./

# Instala TODAS as dependências do seu projeto
RUN npm install

# O "Pulo do Gato": Instala o TypeScript globalmente como administrador do container
# Isso resolve definitivamente qualquer erro de "Permission denied" do Alpine
RUN npm install -g typescript

# Copia o código fonte do seu backend
COPY . .

# Compila o projeto usando o comando global
RUN tsc

# Expõe a porta que sua API usa internamente
EXPOSE 5000

# Inicia o servidor
CMD ["npm", "start"]