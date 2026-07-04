# Ollama image with the three Phi models baked in, so Azure Container Instances
# can start serving immediately with no first-run model download.
# Built in Azure with: az acr build (models are pulled inside Azure's network).
FROM ollama/ollama:latest

# Start the server during build, pull the models into /root/.ollama (which is
# committed into the image layer), then stop.
RUN ollama serve & \
    sleep 10 && \
    ollama pull phi3:mini && \
    ollama pull phi3.5:3.8b && \
    ollama pull phi4-mini:latest && \
    sleep 2

# Bind to all interfaces so the container is reachable outside localhost.
ENV OLLAMA_HOST=0.0.0.0:11434
EXPOSE 11434
